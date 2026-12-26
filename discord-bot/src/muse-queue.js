'use strict';
// Special-request bridge to Muse (no paid AI API).
//
// Discord side: `!mc ask <text>` appends one JSON line to
// muse_queue.jsonl. Muse side: a lightweight watcher (hook) notices
// new lines, Muse judges the request against the safety rules and
// appends a reply line to muse_outbox.jsonl. The Discord bot watches
// the outbox and posts each reply back to the original channel once
// (posted ids are recorded in muse_sent.jsonl).
//
// Request line: {id, time, userId, userName, guildId, channelId,
//                text, snapshot}
// Reply line:   {id, time, status, text}
//   status: in_progress | question | done | refused
// A request counts as handled once a reply with status done/refused
// exists; question means Muse is waiting for the requester's answer
// (the answer comes back as a new `!mc ask` request).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_TEXT = 1000;

// Reject server commands and anything that looks like a secret, so
// neither the queue nor the audit log ever stores them.
const SECRET_PATTERNS = [
  /[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{27,}/, // discord token shape
  /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /(token|password|passwd|secret|api[_-]?key)\s*[:=]\s*\S+/i,
  /(トークン|パスワード|秘密鍵)\s*[:：は]\s*[A-Za-z0-9_\-.]{8,}/,
];
const SERVER_COMMAND = /(^|\s)\/[a-z][a-z0-9_]*/i;

function validateRequestText(text) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: '要求文が空です。使い方: !mc ask <要求文>' };
  if (t.length > MAX_TEXT) return { ok: false, reason: `要求文が長すぎます（${MAX_TEXT}文字まで）。` };
  if (SERVER_COMMAND.test(t)) {
    return { ok: false, reason: 'サーバーコマンド（/で始まる命令）は受け付けません。やりたいことを文章で書いてください。' };
  }
  for (const re of SECRET_PATTERNS) {
    if (re.test(t)) {
      return { ok: false, reason: 'トークン等の秘密情報らしきものが含まれているため受け付けません。秘密情報はDiscordにもキューにも書かないでください。' };
    }
  }
  return { ok: true, text: t };
}

function readJsonl(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch (_) { /* skip broken line */ }
  }
  return out;
}

function appendJsonl(file, obj) {
  fs.appendFileSync(file, JSON.stringify(obj) + '\n', { mode: 0o600 });
}

function newRequestId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `muse-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

const STATUS_LABEL = {
  received: '受付済み（Museの確認待ち）',
  in_progress: '対応中',
  question: '確認質問への回答待ち',
  done: '完了',
  refused: '対応不可として返答済み',
};

function createMuseQueue(deps = {}) {
  const dir = deps.dir || path.resolve(__dirname, '..');
  const queuePath = deps.queuePath || path.join(dir, 'muse_queue.jsonl');
  const outboxPath = deps.outboxPath || path.join(dir, 'muse_outbox.jsonl');
  const sentPath = deps.sentPath || path.join(dir, 'muse_sent.jsonl');

  function appendRequest({ userId, userName, guildId, channelId, text, snapshot }) {
    const entry = {
      id: newRequestId(),
      time: new Date().toISOString(),
      userId: String(userId || ''),
      userName: String(userName || ''),
      guildId: guildId ? String(guildId) : null,
      channelId: String(channelId || ''),
      text,
      snapshot: snapshot || null,
    };
    appendJsonl(queuePath, entry);
    return entry;
  }

  function appendReply({ id, status, text }) {
    const entry = { id, time: new Date().toISOString(), status, text: String(text || '').slice(0, 1800) };
    appendJsonl(outboxPath, entry);
    return entry;
  }

  // Latest reply status per request id.
  function statusById() {
    const map = new Map();
    for (const r of readJsonl(outboxPath)) {
      if (r && r.id) map.set(r.id, r);
    }
    return map;
  }

  function listRequests() {
    const replies = statusById();
    return readJsonl(queuePath).map((q) => ({
      ...q,
      status: replies.has(q.id) ? replies.get(q.id).status : 'received',
      reply: replies.get(q.id) || null,
    }));
  }

  function pendingRequests() {
    return listRequests().filter((q) => q.status === 'received' || q.status === 'in_progress');
  }

  function summary(limit = 5) {
    const all = listRequests();
    const counts = { received: 0, in_progress: 0, question: 0, done: 0, refused: 0 };
    for (const q of all) counts[q.status] = (counts[q.status] || 0) + 1;
    const lines = [
      `Museへの特殊要求: 未処理 ${counts.received + counts.in_progress}件`
      + `（受付済み ${counts.received}／対応中 ${counts.in_progress}）`
      + `、回答待ち ${counts.question}件、完了 ${counts.done}件`,
    ];
    for (const q of all.slice(-limit).reverse()) {
      lines.push(`- ${q.id} [${STATUS_LABEL[q.status] || q.status}] ${q.userName || q.userId}: ${String(q.text).slice(0, 60)}`);
    }
    if (!all.length) lines.push('まだ要求はありません。`!mc ask <要求文>` で送れます。');
    return lines.join('\n');
  }

  // Post outbox replies that have not been posted yet.
  // send(channelId, content) -> Promise. isChannelAllowed(channelId)
  // guards against posting anywhere but the allowlisted channels.
  async function postPendingReplies(send, isChannelAllowed) {
    const queue = new Map(readJsonl(queuePath).map((q) => [q.id, q]));
    const sent = new Set(readJsonl(sentPath).map((s) => s.key));
    let posted = 0;
    for (const r of readJsonl(outboxPath)) {
      if (!r || !r.id || !r.text) continue;
      const key = `${r.id}|${r.time}|${r.status}`;
      if (sent.has(key)) continue;
      const req = queue.get(r.id);
      const channelId = req ? req.channelId : null;
      if (!channelId || (isChannelAllowed && !isChannelAllowed(channelId))) {
        appendJsonl(sentPath, { key, id: r.id, skipped: 'channel-not-allowed', time: new Date().toISOString() });
        sent.add(key);
        continue;
      }
      const label = STATUS_LABEL[r.status] || r.status;
      const mention = req.userId ? `<@${req.userId}> ` : '';
      const content = `${mention}**Museからの返答**（${r.id}／${label}）\n${String(r.text).slice(0, 1700)}`;
      await send(channelId, content);
      appendJsonl(sentPath, { key, id: r.id, channelId, time: new Date().toISOString() });
      sent.add(key);
      posted++;
    }
    return posted;
  }

  // Watch the outbox (fs.watch + slow interval fallback) and post
  // new replies. Returns a stop function.
  function startOutboxWatcher(send, isChannelAllowed, opts = {}) {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try { await postPendingReplies(send, isChannelAllowed); } catch (_) {}
      running = false;
    };
    let watcher = null;
    try {
      watcher = fs.watch(path.dirname(outboxPath), (event, filename) => {
        if (!filename || filename === path.basename(outboxPath)) tick();
      });
    } catch (_) {}
    const timer = setInterval(tick, opts.intervalMs || 15000);
    if (timer.unref) timer.unref();
    tick();
    return () => { if (watcher) watcher.close(); clearInterval(timer); };
  }

  return {
    queuePath, outboxPath, sentPath,
    appendRequest, appendReply, listRequests, pendingRequests, summary,
    postPendingReplies, startOutboxWatcher,
  };
}

module.exports = {
  createMuseQueue, validateRequestText, readJsonl, appendJsonl,
  newRequestId, STATUS_LABEL, MAX_TEXT,
};
