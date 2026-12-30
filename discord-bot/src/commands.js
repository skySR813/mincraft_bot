'use strict';
// Safe command set only. No server commands, no arbitrary block
// breaking, no item dropping, no permission changes. Digging always
// goes: scan -> show result -> confirm button -> external guard.
const { agentRequest } = require('./agent-client');
const { createBotCtl } = require('./botctl');
const { scanChunk, formatScan } = require('./scan');
const { drawMap } = require('./map');
const terrainApi = require('./terrain');
const guard = require('./guard');
const ui = require('./ui');
const { knownChunk, STATUS_LABEL } = require('./chunks');
const { createMuseQueue, validateRequestText } = require('./muse-queue');
const { createViewManager } = require('./view');

const GOTO_BOUNDS = { xMin: -4000, xMax: 4000, yMin: -64, yMax: 320, zMin: -4000, zMax: 4000 };
const HELP = [
  '**Minecraft Bot操作**（許可ユーザー・許可チャンネルのみ）',
  '`!mc start` / 起動ボタン — Bot起動（スポーン確認まで。指示待ちで待機）',
  '`!mc stop` / 退出ボタン — サーバー退出＋プロセス停止確認',
  '`!mc restart` — 再起動',
  '`!mc status` — 状態確認',
  '`!mc map` — 地形・ブロックを反映したチャンク地図＋選択メニュー（選んで「ここへ移動」「ここを掘る」）',
  '`!mc goto x y z` — 座標へ移動',
  '`!mc dig cx cz` — チャンク走査→確認ボタンで掘削開始（16×16全幅）',
  '`!mc dig at x z` — 座標を含むチャンクを掘る',
  '`!mc dig resume` — 保存済み掘削チャンクを走査して再開',
  '`!mc dig stop` — 掘削停止',
  '`!mc chat <文章>` — ゲーム内チャット送信',
  '`!mc ask <要求文>` — 定型コマンドでできない特殊な要求をMuseへ送る（状況を見て判断・操作し、結果をここへ返します）',
  '`!mc ask status` — Museへの要求の処理状況',
  '`!mc view`（`!mc stream`）— 入っているボイスチャンネルへBot参加＋視点ビューアー案内＋状態・地図の定期更新（公式Botは映像配信不可のため代替）',
  '`!mc view stop` — 視点共有終了（ボイス退出）',
  '掘削条件: 岩盤下限より深く掘らない／スポナー等はそのセルだけ残す／足場は置かない（脱出時数個のみ）／家・建築物は避ける／前回位置の周辺限定',
].join('\n');

const ALIASES = {
  '起動': 'start', '退出': 'stop', '状態': 'status', '地図': 'map',
  '使い方': 'help', 'ヘルプ': 'help', '再起動': 'restart', '相談': 'ask', '特殊': 'ask',
  '視点': 'view', '配信': 'view',
};

// Pure parser (unit-tested). Returns {action, ...} or {action:'unknown'}.
function parseCommand(text) {
  const trimmed = String(text || '').trim();
  if (!/^!mc(\s|$)/i.test(trimmed)) return { action: 'ignore' };
  const rest = trimmed.replace(/^!mc\s*/i, '');
  const parts = rest.split(/\s+/).filter(Boolean);
  let sub = (parts[0] || 'help').toLowerCase();
  sub = ALIASES[sub] || sub;

  if (sub === 'help') return { action: 'help' };
  if (sub === 'status') return { action: 'status' };
  if (sub === 'start') return { action: 'start' };
  if (sub === 'stop' || sub === 'quit' || sub === 'exit') return { action: 'stop' };
  if (sub === 'restart') return { action: 'restart' };
  if (sub === 'map') return { action: 'map', view: parts[1] === 'wide' || parts[1] === '全体' ? 'wide' : 'near' };
  if (sub === 'view' || sub === 'stream') {
    const a = (parts[1] || '').toLowerCase();
    if (a === 'stop' || a === '終了' || a === '停止') return { action: 'viewstop' };
    return { action: 'view' };
  }
  if (sub === 'goto') {
    const [x, y, z] = parts.slice(1, 4).map(Number);
    if (![x, y, z].every(Number.isFinite)) return { action: 'error', message: '使い方: !mc goto x y z' };
    return { action: 'goto', x, y, z };
  }
  if (sub === 'dig') {
    const a = (parts[1] || '').toLowerCase();
    if (a === 'stop') return { action: 'digstop' };
    if (a === 'resume' || a === 'start') return { action: 'digresume' };
    if (a === 'at') {
      const [x, z] = parts.slice(2, 4).map(Number);
      if (![x, z].every(Number.isFinite)) return { action: 'error', message: '使い方: !mc dig at x z' };
      return { action: 'digscan', cx: Math.floor(x / 16), cz: Math.floor(z / 16) };
    }
    const [cx, cz] = parts.slice(1, 3).map(Number);
    if (![cx, cz].every(Number.isFinite)) {
      return { action: 'error', message: '使い方: !mc dig cx cz（例: !mc dig -14 18）/ !mc dig resume / !mc dig stop' };
    }
    return { action: 'digscan', cx: Math.trunc(cx), cz: Math.trunc(cz) };
  }
  if (sub === 'ask' || sub === 'muse') {
    const text = rest.replace(/^(ask|muse|相談|特殊)\s*/i, '').trim();
    if (!text || text === 'status' || text === '状態') return { action: 'askstatus' };
    return { action: 'ask', text };
  }
  if (sub === 'chat') {
    const msg = rest.replace(/^chat\s+/i, '');
    return { action: 'chat', text: msg };
  }
  return { action: 'unknown', sub };
}

function inBounds(x, y, z) {
  return x >= GOTO_BOUNDS.xMin && x <= GOTO_BOUNDS.xMax
    && y >= GOTO_BOUNDS.yMin && y <= GOTO_BOUNDS.yMax
    && z >= GOTO_BOUNDS.zMin && z <= GOTO_BOUNDS.zMax;
}

function formatStatus(st, guardSt) {
  const lines = [];
  if (!st.agentRunning) {
    lines.push('Bot: **停止中**（プロセスなし）');
  } else if (st.spawned && st.observe) {
    const p = st.observe.position || {};
    lines.push(`Bot: **入場中** 座標 (${Number(p.x).toFixed(1)}, ${Number(p.y).toFixed(1)}, ${Number(p.z).toFixed(1)}) HP ${st.observe.health}/20 空腹 ${st.observe.food}/20`);
    const inv = {};
    for (const i of st.observe.inventory || []) inv[i.name] = (inv[i.name] || 0) + i.count;
    const top = Object.entries(inv).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([n, c]) => `${n}×${c}`).join(', ') || 'なし';
    lines.push(`持ち物: ${top}`);
    const pick = Object.keys(inv).filter((n) => n.includes('pickaxe'));
    lines.push(`ツルハシ: ${pick.length ? pick.map((n) => `${n}×${inv[n]}`).join(', ') : '**なし**'}`);
  } else {
    lines.push('Bot: **プロセス稼働中だが未スポーン**（サーバーに入れていない可能性）');
  }
  lines.push(`ViaProxy: ${st.viaproxyListening ? '稼働中（25568番）' : '停止中'}`);
  const d = st.digState;
  if (d) {
    lines.push(`保存済み掘削: chunk(${d.chunkX},${d.chunkZ}) y=${d.yTop}〜${d.yBottom} ${d.nextIndex}/1024セル 掘削${d.dug ?? '-'} スキップ${d.skipped ?? '-'}${d.complete ? '（完了）' : ''}`);
  }
  if (guardSt && guardSt.job) {
    lines.push(`掘削ガード: ${guardSt.running ? '**実行中**' : '停止中'} chunk(${guardSt.job.cx},${guardSt.job.cz}) 下限y=${guardSt.job.floor} 開始 ${guardSt.job.startedAt || ''}`);
    if (guardSt.logTail && guardSt.logTail.length) {
      lines.push('ガードログ: ' + guardSt.logTail[guardSt.logTail.length - 1].slice(0, 160));
    }
  }
  return lines.join('\n');
}

function formatJst(iso) {
  if (!iso) return '時刻不明';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false }) + ' JST';
}

// Pending dig confirmations: id -> {cx,cz,scan,startTop,userId,expires}
const pendingScans = new Map();
let pendingSeq = 0;

function createHandler(deps = {}) {
  const botctl = deps.botctl || createBotCtl(deps.botctlDeps);
  const request = deps.agentRequest || agentRequest;
  const scan = deps.scanChunk || scanChunk;
  const guardApi = deps.guard || guard;
  const draw = deps.drawMap || drawMap;
  const terrain = deps.terrain || terrainApi;
  const museQueue = deps.museQueue || createMuseQueue();
  const viewManager = deps.viewManager || createViewManager(deps.viewDeps);

  async function statusReply() {
    const st = await botctl.status();
    return {
      content: formatStatus(st, guardApi.guardStatus()),
      components: st.agentRunning && !st.spawned ? ui.restartComponents() : ui.mainComponents(),
      status: st,
    };
  }

  async function startReply(progress) {
    const r = await botctl.startBot(progress);
    if (r.state === 'already-spawned') {
      return { content: '既に起動して入場中です（二重起動はしません）。\n' + formatStatus(r.status, guardApi.guardStatus()), components: ui.mainComponents() };
    }
    if (r.state === 'running-not-spawned') {
      return {
        content: 'Botプロセスは稼働中ですが、スポーンできていません。再起動して入場し直しますか？',
        components: ui.restartComponents(),
      };
    }
    if (r.state === 'spawned') {
      const notes = [];
      if (r.autoResumeDisabled) notes.push('保存済み掘削の自動再開は無効化しました');
      if (r.autoDigStopped) notes.push('自動再開していた掘削を止めました');
      return {
        content: '起動してスポーンを確認しました。指示待ちで待機しています。'
          + (notes.length ? `\n（${notes.join('／')}）` : '')
          + '\n' + formatStatus(r.status, guardApi.guardStatus()),
        components: ui.mainComponents(),
      };
    }
    return {
      content: `起動を試みましたが、180秒以内にスポーン確認できませんでした（${r.lastError || '原因不明'}）。プロセスは再試行中の可能性があります。状態を確認するか、再起動してください。`,
      components: ui.restartComponents(),
    };
  }

  async function stopReply(progress) {
    const g = await guardApi.stopDigGuard();
    if (g.guardWasRunning) progress('掘削ガードを止めました');
    const r = await botctl.stopBot(progress);
    if (r.state === 'already-stopped') {
      return { content: 'Botは既に停止しています。', components: ui.mainComponents() };
    }
    return {
      content: `退出しました（${r.state === 'stopped' ? '通常退出' : 'プロセス終了'}、停止確認済み）。`,
      components: ui.mainComponents(),
    };
  }

  async function mapReply(view, selected, progress = () => {}) {
    const st = await botctl.status();
    const botPos = st.spawned && st.observe ? st.observe.position : null;
    // Terrain: sample the top block of each column in a 5x5-chunk area
    // around the selected chunk / bot / anchor, merge into the persistent
    // cache, and paint it under the digging-status frames.  When the bot
    // is not in the world, fall back to the cache (with its fetch time) or
    // to an explicit "no terrain data" map.
    let terrainCells = null;
    let terrainMeta = null;
    let terrainNote = '';
    const cache = terrain.loadTerrainCache();
    if (botPos) {
      const botCx = Math.floor(botPos.x / 16);
      const botCz = Math.floor(botPos.z / 16);
      const center = selected || { cx: botCx, cz: botCz };
      progress('地形を取得しています（周辺5×5チャンクの最上位ブロック）…');
      try {
        const fresh = await terrain.fetchTerrain({
          centerCx: center.cx, centerCz: center.cz, chunkRadius: 2,
          timeoutMs: 45000,
          onProgress: ({ rowsDone, rowsTotal }) => {
            if (rowsDone % 16 === 0) progress(`地形取得中… ${Math.round(rowsDone / rowsTotal * 100)}%`);
          },
        });
        const merged = terrain.mergeTerrainCache(fresh);
        terrainCells = terrain.terrainIndex(merged.cells);
        terrainMeta = { fetchedAt: fresh.fetchedAt, cached: false, partial: fresh.partial };
        terrainNote = `地形: Bot周辺5×5チャンク（中心チャンク ${center.cx},${center.cz}）の最上位ブロックを色分けし、高さで陰影を付けています。`
          + `取得 ${fresh.cells.length}/${fresh.totalColumns}列`
          + (fresh.unknown ? `、未読み込み等 ${fresh.unknown}列は斜線（未取得）` : '')
          + (fresh.partial ? '。時間切れのため部分取得です（残りは斜線）' : '')
          + '。斜線範囲は地形未取得です。';
      } catch (e) {
        if (cache && cache.cells.length) {
          terrainCells = terrain.terrainIndex(cache.cells);
          terrainMeta = { fetchedAt: cache.fetchedAt, cached: true, partial: false };
          terrainNote = `地形取得に失敗したため、最終取得（${formatJst(cache.fetchedAt)}）のキャッシュ地形を表示しています。斜線範囲は未取得です。`;
        } else {
          terrainNote = `地形取得に失敗しました（${String(e.message || e).slice(0, 80)}）。地形未取得のため斜線表示です。`;
        }
      }
    } else if (cache && cache.cells.length) {
      terrainCells = terrain.terrainIndex(cache.cells);
      terrainMeta = { fetchedAt: cache.fetchedAt, cached: true, partial: false };
      terrainNote = `Bot未入場のため、最終取得（${formatJst(cache.fetchedAt)}）のキャッシュ地形を表示しています。斜線範囲は未取得です。`;
    } else {
      terrainNote = '地形未取得（Bot未入場でキャッシュもありません）。斜線は未取得範囲で、枠の色が掘削ステータスです。Botを起動して近くで地図を開くと地形が記録されます。';
    }
    const png = draw({
      view: view || 'near', botPos, selected: selected || null,
      terrain: terrainCells, terrainMeta,
    });
    const lines = [
      view === 'wide' ? '地形チャンク地図（全体）' : '地形チャンク地図（前回位置の周辺）',
      terrainNote,
      '枠の色が掘削ステータス（緑=完了、赤=停止中、黄=後回し、紫=避ける、青=次候補）、オレンジ枠が前回位置、黄色がBotです。',
      'Discordの画像はクリック位置を取得できないため、下のメニューでチャンクを選んでください。選ぶと「ここへ移動」「ここを掘る」ボタンが出ます。',
    ];
    if (botPos) lines.push(`Bot現在位置: (${Number(botPos.x).toFixed(1)}, ${Number(botPos.y).toFixed(1)}, ${Number(botPos.z).toFixed(1)})`);
    else lines.push('Botは入場していないため、現在位置は表示していません。');
    if (selected) lines.push(ui.chunkSummary(selected.cx, selected.cz));
    return {
      content: lines.join('\n'),
      files: [{ name: 'chunk-map.png', buffer: png }],
      components: selected
        ? [...ui.chunkActionComponents(selected.cx, selected.cz), ...ui.mapComponents(view).slice(0, 1)]
        : ui.mapComponents(view),
    };
  }

  async function gotoReply(x, y, z, progress) {
    if (!inBounds(x, y, z)) return { content: '座標が許可範囲外です。', components: ui.mainComponents() };
    const st = await botctl.status();
    if (!st.spawned) return { content: 'Botが入場していないため移動できません。先に起動してください。', components: ui.mainComponents() };
    progress(`(${x}, ${y}, ${z}) へ移動します…`);
    await request('goto', { x, y, z, range: 1, timeoutMs: 120000 }, { timeoutMs: 130000 });
    const after = await botctl.status();
    const p = after.observe ? after.observe.position : {};
    return {
      content: `移動結果: 現在 (${Number(p.x).toFixed(1)}, ${Number(p.y).toFixed(1)}, ${Number(p.z).toFixed(1)}) HP ${after.observe ? after.observe.health : '?'}/20 空腹 ${after.observe ? after.observe.food : '?'}/20`,
      components: ui.mainComponents(),
    };
  }

  async function moveToChunkReply(cx, cz, progress) {
    const st = await botctl.status();
    if (!st.spawned) return { content: 'Botが入場していないため移動できません。先に起動してください。', components: ui.mainComponents() };
    progress(`チャンク (${cx},${cz}) の地面の高さを走査します…`);
    let targetY = 64;
    let note = '';
    try {
      const s = await scan(cx, cz, {});
      if (!s.unscannable && s.groundTop !== null) {
        targetY = s.groundTop + 1;
        note = `（地面 y=${s.groundTop}、建築物${s.building}個）`;
      } else {
        note = '（走査不可のため y=64 を目標にします。近づいてから再確認してください）';
      }
    } catch (e) {
      note = `（走査失敗: ${String(e.message || e).slice(0, 80)}。y=64を目標にします）`;
    }
    return gotoReply(cx * 16 + 8.5, targetY, cz * 16 + 8.5, progress)
      .then((r) => ({ ...r, content: `チャンク (${cx},${cz}) 中央へ移動${note}\n${r.content}` }));
  }

  async function digScanReply(cx, cz, ctx, progress) {
    const st = await botctl.status();
    if (!st.spawned) {
      return { content: 'Botが入場していないため走査できません。先に起動して、掘るチャンクの近くまで移動してください（未読み込みチャンクは走査できません）。', components: ui.mainComponents() };
    }
    const g = guardApi.guardStatus();
    if (g.running) {
      return { content: `掘削ガードが実行中です（chunk ${g.job.cx},${g.job.cz}）。先に掘削停止してください。`, components: ui.mainComponents() };
    }
    progress(`チャンク (${cx},${cz}) を走査します（上面・建築物・保護セル・岩盤）…`);
    const s = await scan(cx, cz, {
      onProgress: (done, total) => {
        if (done % 16000 < 4000) progress(`走査中… ${Math.round(done / total * 100)}%`);
      },
    });
    // Resume point: if saved state is this chunk, re-check only a few
    // layers above where it stopped (never below the floor).
    let startTop = s.groundTop;
    let resumeNote = '';
    const d = st.digState;
    if (d && d.chunkX === cx && d.chunkZ === cz && s.groundTop !== null) {
      startTop = Math.min(s.groundTop, Math.max(s.floor, (d.yTop ?? s.groundTop) + 7));
      resumeNote = `\n保存済み掘削の続きとして y=${startTop} 層から再開します（保存状態 y=${d.yTop}〜${d.yBottom}、${d.nextIndex}/1024）`;
    }
    const id = String(++pendingSeq);
    pendingScans.set(id, {
      cx, cz, scan: s, startTop, userId: ctx.userId,
      expires: Date.now() + 10 * 60 * 1000,
    });
    const refuse = s.verdict === 'refuse';
    return {
      content: formatScan(s) + resumeNote + (refuse
        ? '\n**この範囲は掘りません。**別のチャンクを選んでください。'
        : '\nこの範囲で掘削を開始しますか？（開始後は外部監視が下限・保護セルを守ります）'),
      components: ui.digConfirmComponents(id, refuse),
    };
  }

  async function digGoReply(id, ctx) {
    const pending = pendingScans.get(id);
    if (!pending || pending.expires < Date.now()) {
      pendingScans.delete(id);
      return { content: '確認の有効期限が切れました。もう一度走査してください。', components: ui.mainComponents() };
    }
    if (pending.userId !== ctx.userId) {
      return { content: '走査した本人のみ開始できます。', components: ui.mainComponents() };
    }
    pendingScans.delete(id);
    if (pending.scan.verdict === 'refuse') {
      return { content: '走査結果が「掘らない」判定のため開始しません。', components: ui.mainComponents() };
    }
    const job = guardApi.startDigGuard({
      cx: pending.cx, cz: pending.cz, scan: pending.scan, startTop: pending.startTop,
    });
    try {
      await request('say', {
        text: `チャンク x=${pending.cx * 16}〜${pending.cx * 16 + 15}、z=${pending.cz * 16}〜${pending.cz * 16 + 15} を16x16全幅で掘ります。スポナーはそのセルだけ残し、岩盤の層より下は掘りません。`,
      }, { timeoutMs: 8000 });
    } catch (_) {}
    return {
      content: `掘削を開始しました。チャンク (${job.cx},${job.cz}) y=${job.top}層から下限 y=${job.floor} まで、16×16全幅。\n外部監視が保護セル・下限・停滞を見ています。進捗は「状態」で確認、止める場合は「掘削停止」を押してください。`,
      components: ui.mainComponents(),
    };
  }

  async function digStopReply() {
    const r = await guardApi.stopDigGuard();
    if (!r.guardWasRunning && !r.cancelled) {
      return { content: '掘削は実行中ではありません。', components: ui.mainComponents() };
    }
    return { content: '掘削を停止しました。進捗は保存されています。', components: ui.mainComponents() };
  }

  async function chatReply(text) {
    const msg = String(text || '').trim().slice(0, 200);
    if (!msg || msg.startsWith('/')) {
      return { content: '送信できません（空、またはサーバーコマンドは禁止）。', components: ui.mainComponents() };
    }
    const st = await botctl.status();
    if (!st.spawned) return { content: 'Botが入場していないため送信できません。', components: ui.mainComponents() };
    await request('say', { text: msg }, { timeoutMs: 8000 });
    return { content: 'ゲーム内チャットへ送信しました。', components: ui.mainComponents() };
  }

  async function askReply(text, ctx) {
    const v = validateRequestText(text);
    if (!v.ok) return { content: v.reason, components: ui.mainComponents() };
    let snapshot = null;
    try {
      const st = await botctl.status();
      snapshot = {
        spawned: !!st.spawned,
        agentRunning: !!st.agentRunning,
        position: st.observe ? st.observe.position : null,
        health: st.observe ? st.observe.health : null,
        food: st.observe ? st.observe.food : null,
        digState: st.digState || null,
        guardRunning: !!guardApi.guardStatus().running,
        statusText: formatStatus(st, guardApi.guardStatus()),
      };
    } catch (e) {
      snapshot = { error: String(e.message || e).slice(0, 120) };
    }
    const entry = museQueue.appendRequest({
      userId: ctx.userId, userName: ctx.userName,
      guildId: ctx.guildId, channelId: ctx.channelId,
      text: v.text, snapshot,
    });
    return {
      content: `Museへ送りました（受付ID: ${entry.id}）。状況を見て判断し、対応結果をこのチャンネルへ返します。`
        + '破壊的・曖昧な要求の場合は、実行前に確認質問が返ることがあります。'
        + '処理状況は `!mc ask status` で確認できます。',
      components: ui.mainComponents(),
      museRequestId: entry.id,
    };
  }

  function askStatusReply() {
    return { content: museQueue.summary(), components: ui.mainComponents() };
  }


  // Periodic view update: status text + cached-terrain map image.
  // (No fresh terrain fetch here; that is `!mc map`'s job, up to 45s.)
  async function viewUpdateReply() {
    const st = await botctl.status();
    const botPos = st.spawned && st.observe ? st.observe.position : null;
    const cache = terrain.loadTerrainCache();
    const png = draw({
      view: 'near', botPos, selected: null,
      terrain: cache && cache.cells.length ? terrain.terrainIndex(cache.cells) : null,
      terrainMeta: cache && cache.cells.length
        ? { fetchedAt: cache.fetchedAt, cached: true, partial: false } : null,
    });
    return {
      content: '視点共有の定期更新\n' + formatStatus(st, guardApi.guardStatus()),
      files: [{ name: 'chunk-map.png', buffer: png }],
    };
  }

  async function viewReply(ctx) {
    const r = await viewManager.start({
      guildId: ctx.guildId,
      voiceChannel: ctx.voiceChannel || null,
      adapterCreator: ctx.voiceAdapterCreator,
      botPermissions: ctx.botVoicePermissions || null,
      postUpdate: ctx.postUpdate || null,
      makeUpdate: viewUpdateReply,
    });
    return { content: r.message, components: ui.mainComponents(), viewOk: r.ok };
  }

  function viewStopReply(ctx) {
    const r = viewManager.stop(ctx.guildId, 'manual');
    return {
      content: r.stopped
        ? `視点共有を終了し、ボイスチャンネル「${r.channelName || ''}」から退出しました。`
        : '視点共有は実行中ではありません。',
      components: ui.mainComponents(),
    };
  }

  // ctx: {userId, userName, guildId, channelId, onProgress(text), voiceChannel, voiceAdapterCreator, botVoicePermissions, postUpdate}
  async function handleCommand(text, ctx = {}) {
    const progress = ctx.onProgress || (() => {});
    const cmd = parseCommand(text);
    switch (cmd.action) {
      case 'ignore': return null;
      case 'help': return { content: HELP, components: ui.mainComponents() };
      case 'error': return { content: cmd.message, components: ui.mainComponents() };
      case 'status': return statusReply();
      case 'start': return startReply(progress);
      case 'stop': return stopReply(progress);
      case 'restart': {
        const r = await botctl.restartBot(progress);
        return {
          content: r.started.state === 'spawned'
            ? '再起動してスポーンを確認しました。指示待ちで待機しています。\n' + formatStatus(r.started.status, guardApi.guardStatus())
            : `再起動しましたがスポーン確認できませんでした（${r.started.state}）。`,
          components: ui.mainComponents(),
        };
      }
      case 'map': return mapReply(cmd.view, null, progress);
      case 'goto': return gotoReply(cmd.x, cmd.y, cmd.z, progress);
      case 'digscan': return digScanReply(cmd.cx, cmd.cz, ctx, progress);
      case 'digresume': {
        const d = botctl.digState();
        if (!d) return { content: '保存済み掘削状態がありません。地図からチャンクを選んでください。', components: ui.mainComponents() };
        return digScanReply(d.chunkX, d.chunkZ, ctx, progress);
      }
      case 'digstop': return digStopReply();
      case 'chat': return chatReply(cmd.text);
      case 'ask': return askReply(cmd.text, ctx);
      case 'askstatus': return askStatusReply();
      case 'view': return viewReply(ctx);
      case 'viewstop': return viewStopReply(ctx);
      default: return { content: '不明な命令です。\n' + HELP, components: ui.mainComponents() };
    }
  }

  // Buttons / select menus. customId like 'mc:move:-14,18'.
  async function handleInteraction(customId, values, ctx = {}) {
    const progress = ctx.onProgress || (() => {});
    const [prefix, action, arg] = String(customId).split(':');
    if (prefix !== 'mc') return null;
    switch (action) {
      case 'start': return startReply(progress);
      case 'stop': return stopReply(progress);
      case 'restart': return handleCommand('!mc restart', ctx);
      case 'status': return statusReply();
      case 'help': return { content: HELP, components: ui.mainComponents() };
      case 'map': return mapReply('near', null, progress);
      case 'mapwide': return mapReply('wide', null, progress);
      case 'digstop': return digStopReply();
      case 'cancel': return { content: 'やめました。', components: ui.mainComponents() };
      case 'selchunk': {
        const [cx, cz] = String((values || [])[0] || '').split(',').map(Number);
        if (![cx, cz].every(Number.isFinite)) return { content: 'チャンクを選んでください。', components: ui.mapComponents('near') };
        return mapReply('near', { cx, cz }, progress);
      }
      case 'move': {
        const [cx, cz] = String(arg || '').split(',').map(Number);
        return moveToChunkReply(cx, cz, progress);
      }
      case 'digscan': {
        const [cx, cz] = String(arg || '').split(',').map(Number);
        return digScanReply(cx, cz, ctx, progress);
      }
      case 'diggo': return digGoReply(arg, ctx);
      case 'view': return viewReply(ctx);
      case 'viewstop': return viewStopReply(ctx);
      default: return null;
    }
  }

  // Modal submissions: fields = {x,y,z} or {cx,cz} (strings)
  async function handleModal(customId, fields, ctx = {}) {
    const progress = ctx.onProgress || (() => {});
    if (customId === 'mc:coordsmodal') {
      const [x, y, z] = [fields.x, fields.y, fields.z].map(Number);
      if (![x, y, z].every(Number.isFinite)) {
        return { content: '座標は数字で入力してください。', components: ui.mainComponents() };
      }
      return gotoReply(x, y, z, progress);
    }
    if (customId === 'mc:digmodal') {
      const [cx, cz] = [fields.cx, fields.cz].map(Number);
      if (![cx, cz].every(Number.isFinite)) {
        return { content: 'チャンク座標は数字で入力してください。', components: ui.mainComponents() };
      }
      return digScanReply(Math.trunc(cx), Math.trunc(cz), ctx, progress);
    }
    return null;
  }

  return { handleCommand, handleInteraction, handleModal, statusReply, viewManager };
}

const defaultHandler = createHandler();

module.exports = {
  parseCommand, createHandler, formatStatus, inBounds, HELP, GOTO_BOUNDS,
  handleCommand: defaultHandler.handleCommand,
  handleInteraction: defaultHandler.handleInteraction,
  handleModal: defaultHandler.handleModal,
  _pendingScans: pendingScans,
  _knownChunk: knownChunk, _STATUS_LABEL: STATUS_LABEL,
};
