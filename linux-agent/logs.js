// Minecraft Bot log viewer (LAN/Tailscale only).
// Separate from gui.js/agent.js: restarting this process does not stop the Bot.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const dir = __dirname;
const LOG_PORT = parseInt(process.env.LOG_PORT || '3010', 10);
const LOG_HOST = process.env.LOG_HOST || '0.0.0.0';
const TAIL_BYTES = 256 * 1024;
const MAX_CHUNK_BYTES = 256 * 1024;

const SOURCES = {
  chat: {
    label: 'ゲーム内チャット',
    file: path.join(dir, 'agent.out'),
    chat: true,
    tailBytes: 4 * 1024 * 1024,
  },
  journal: {
    label: 'Bot実行ログ（systemd journal・最新）',
    journalUnit: 'mc-ros-agent.service',
  },
  agent_out: {
    label: 'Bot実行ログ（agent.out・旧）',
    file: path.join(dir, 'agent.out'),
  },
  agent_log: {
    label: 'Botログ（agent.log）',
    file: path.join(dir, 'agent.log'),
  },
  decision: {
    label: '判断ログ（decision.log）',
    file: path.join(dir, 'decision.log'),
  },
  server: {
    label: 'ローカルサーバーログ（latest.log）',
    file: path.resolve(dir, '../../mc-server/logs/latest.log'),
  },
};

function readGuiToken() {
  return fs.readFileSync(path.join(dir, 'gui.token'), 'utf8').trim();
}

function readAgentTokenForRedaction() {
  try {
    const envText = fs.readFileSync(path.join(dir, 'agent.env'), 'utf8');
    for (const line of envText.split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0 && line.slice(0, i) === 'AGENT_TOKEN') return line.slice(i + 1).trim();
    }
  } catch (_) {}
  return '';
}

const guiToken = readGuiToken();
const agentToken = readAgentTokenForRedaction();

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function authed(req, url) {
  return safeEqual(url.searchParams.get('token'), guiToken) ||
    safeEqual(req.headers['x-gui-token'], guiToken);
}

function isPrivateAddress(address) {
  let ip = String(address || '').toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;

  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some(p => !/^\d+$/.test(p))) return false;
  const [a, b] = parts.map(Number);
  return a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127) || // Tailscale CGNAT range
    (a === 169 && b === 254);
}

function redact(text) {
  let out = text;
  for (const secret of [guiToken, agentToken]) {
    if (secret && secret.length >= 8) out = out.split(secret).join('[redacted]');
  }
  out = out.replace(/([?&]token=)[^&\s"']+/gi, '$1[redacted]');
  out = out.replace(/(authorization\s*:\s*bearer\s+)[^\s"']+/gi, '$1[redacted]');
  out = out.replace(/((?:AGENT_TOKEN|GUI_TOKEN|token)["'\s:=]+)[A-Za-z0-9._~+\/-]{8,}/gi, '$1[redacted]');
  return out;
}

function formatChatText(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(minecraft-chat-reply|minecraft-chat-sent|minecraft-chat)\s+(\{.*\})\s*$/);
    if (!m) continue;
    try {
      const e = JSON.parse(m[2]);
      const t = e.time ? new Date(e.time).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false }) : '';
      if (m[1] === 'minecraft-chat') out.push(`[${t}] 受信 ${e.username || '?'}: ${e.message || ''}`);
      else out.push(`[${t}] Bot送信${e.username ? ' → ' + e.username : ''}: ${e.message || ''}`);
    } catch (_) {}
  }
  return out.length ? out.join('\n') + '\n' : '';
}

async function readLogChunk(sourceName, offsetParam) {
  const source = SOURCES[sourceName];
  let stat;
  try {
    stat = await fs.promises.stat(source.file);
  } catch (_) {
    return {
      ok: true,
      source: sourceName,
      label: source.label,
      exists: false,
      size: 0,
      mtimeMs: null,
      offset: 0,
      nextOffset: 0,
      reset: offsetParam !== null,
      text: '',
    };
  }

  const size = stat.size;
  let start;
  let reset = false;
  if (offsetParam === null || !Number.isFinite(offsetParam) || offsetParam < 0 || offsetParam > size) {
    start = Math.max(0, size - (source.tailBytes || TAIL_BYTES));
    reset = offsetParam !== null;
  } else {
    start = Math.floor(offsetParam);
  }

  const length = Math.min(size - start, source.chat ? (source.tailBytes || MAX_CHUNK_BYTES) : MAX_CHUNK_BYTES);
  if (length <= 0) {
    return {
      ok: true,
      source: sourceName,
      label: source.label,
      exists: true,
      size,
      mtimeMs: stat.mtimeMs,
      offset: start,
      nextOffset: start,
      reset,
      text: '',
    };
  }

  const handle = await fs.promises.open(source.file, 'r');
  let buffer;
  try {
    buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    buffer = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }

  let consumed = buffer.length;
  let view = buffer;

  // When starting from a tail window, discard the first partial line.
  if ((offsetParam === null || reset) && start > 0) {
    const firstNewline = view.indexOf(0x0a);
    if (firstNewline >= 0) {
      const skip = firstNewline + 1;
      view = view.subarray(skip);
      start += skip;
      consumed -= skip;
    }
  }

  // Do not deliver a partial final line during live append. If one line is
  // larger than a whole chunk, deliver the chunk so progress cannot stall.
  if (view.length > 0 && view[view.length - 1] !== 0x0a) {
    const lastNewline = view.lastIndexOf(0x0a);
    if (lastNewline >= 0) {
      consumed -= view.length - (lastNewline + 1);
      view = view.subarray(0, lastNewline + 1);
    } else if (view.length < (source.chat ? (source.tailBytes || MAX_CHUNK_BYTES) : MAX_CHUNK_BYTES)) {
      consumed = 0;
      view = Buffer.alloc(0);
    }
  }

  return {
    ok: true,
    source: sourceName,
    label: source.label,
    exists: true,
    size,
    mtimeMs: stat.mtimeMs,
    offset: start,
    nextOffset: start + consumed,
    reset,
    text: redact(source.chat ? formatChatText(view.toString('utf8')) : view.toString('utf8')),
  };
}

function execJournal(args) {
  return new Promise((resolve, reject) => {
    execFile('journalctl', args, { maxBuffer: 1024 * 1024, timeout: 10000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message || error).trim()));
      else resolve(stdout);
    });
  });
}

async function readJournalChunk(sourceName, cursorParam) {
  const source = SOURCES[sourceName];
  const validCursor = typeof cursorParam === 'string' && /^[A-Za-z0-9_=;:.-]+$/.test(cursorParam);
  const baseArgs = ['--user', '-u', source.journalUnit, '--no-pager', '-o', 'short-iso', '--show-cursor'];
  let reset = !validCursor;
  let output;
  try {
    output = await execJournal(validCursor ? [...baseArgs, `--after-cursor=${cursorParam}`] : [...baseArgs, '-n', '500']);
  } catch (error) {
    if (!validCursor) throw error;
    reset = true;
    output = await execJournal([...baseArgs, '-n', '500']);
  }
  let cursor = validCursor ? cursorParam : '';
  const lines = output.split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    if (line.startsWith('-- cursor: ')) cursor = line.slice('-- cursor: '.length).trim();
    else if (line && line !== '-- No entries --') kept.push(line);
  }
  const text = kept.length ? redact(kept.join('\n') + '\n') : '';
  return {
    ok: true,
    source: sourceName,
    label: source.label,
    exists: true,
    size: Buffer.byteLength(text),
    mtimeMs: Date.now(),
    offset: cursorParam || '',
    nextOffset: cursor,
    reset,
    text,
  };
}

function currentTarget() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(dir, 'agent.env'), 'utf8').split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0 && ['MC_HOST', 'MC_PORT', 'MC_VERSION'].includes(line.slice(0, i))) out[line.slice(0, i)] = line.slice(i + 1).trim();
    }
  } catch (_) {}
  return out;
}

const html = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Minecraft Bot ログ</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#111318;color:#e8e8e8}
  header{position:sticky;top:0;z-index:2;background:#1b1e26;border-bottom:1px solid #343945;padding:10px 12px}
  h1{font-size:18px;margin:0 0 8px}
  .tabs,.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .controls{margin-top:8px}
  button,select,input{font:inherit;border:1px solid #454c5c;border-radius:6px;background:#262b36;color:#f2f2f2;padding:7px 10px}
  button{cursor:pointer}
  button:hover{background:#303746}
  button.active{background:#3a6ea5;border-color:#6aa6d8}
  .navlink{display:inline-block;border:1px solid #454c5c;border-radius:6px;background:#262b36;color:#f2f2f2;padding:7px 10px;text-decoration:none}
  .navlink:hover{background:#303746}
  button.paused{background:#8a5a1d;border-color:#c98a2d}
  label{display:inline-flex;gap:5px;align-items:center;color:#cfd5df}
  input[type="search"]{min-width:min(320px,80vw)}
  #status{margin-top:8px;color:#aeb7c6;font-size:13px;overflow-wrap:anywhere}
  #log{height:calc(100vh - 150px);overflow:auto;padding:10px 12px 28px;font:12.5px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
  .line{padding:1px 4px;border-radius:3px}
  .line:nth-child(even){background:rgba(255,255,255,.018)}
  .important{border-left:3px solid #d8a33a}
  .death,.error{color:#ffb4b4}
  .stuck{color:#ffd28a}
  .skill{color:#b7e3ff}
  .respawn{color:#e2b7ff}
  .chest{color:#b9f2c2}
  mark{background:#ffe082;color:#111;padding:0 1px}
  @media(max-width:700px){#log{height:calc(100vh - 205px);font-size:11.5px}h1{font-size:16px}}
</style>
</head>
<body>
<header>
  <h1>Minecraft Bot ログ</h1>
  <nav class="tabs" id="tabs" aria-label="ログ種類"></nav>
  <div class="controls"><a class="navlink" id="perceptionLink" href="#">Bot認識環境（GUI 3009）</a><a class="navlink" id="guiLink" href="#">操作GUI</a></div>
  <div class="controls">
    <button id="pause" type="button">一時停止</button>
    <label><input id="autoscroll" type="checkbox" checked> 自動スクロール</label>
    <input id="search" type="search" placeholder="検索（部分一致）" autocomplete="off">
    <select id="category" aria-label="絞り込み">
      <option value="all">すべて</option>
      <option value="important">重要イベント</option>
      <option value="death">死亡</option>
      <option value="stuck">詰まり</option>
      <option value="skill">スキル成功/失敗</option>
      <option value="respawn">意図的リスポーン</option>
      <option value="chest">チェスト確認</option>
      <option value="error">エラー/切断</option>
    </select>
    <button id="reload" type="button">末尾を再読込</button>
    <button id="clear" type="button">表示クリア</button>
  </div>
  <div id="status">読み込み中…</div>
</header>
<main id="log" aria-live="off"></main>
<script>
const token = new URLSearchParams(location.search).get('token') || '';
document.getElementById('perceptionLink').href = 'http://' + location.hostname + ':3009/?token=' + encodeURIComponent(token) + '#perception';
document.getElementById('guiLink').href = 'http://' + location.hostname + ':3009/?token=' + encodeURIComponent(token);
const sources = [
  ['chat', 'ゲーム内チャット'],
  ['journal', 'Bot実行ログ（systemd・最新）'],
  ['agent_out', 'agent.out（旧）'],
  ['agent_log', 'agent.log'],
  ['decision', 'decision.log'],
  ['server', 'サーバー']
];
const patterns = {
  death: /death|died|was killed|was shot|was slain|killed helperbot|死亡/i,
  stuck: /stuck|front-blocked|no a\\* path|loop|詰ま/i,
  skill: /skill-outcome|task-completed|task-failed|succeeded|failed|cancelled|スキル/i,
  respawn: /intentional.*respawn|respawn|意図的.*リスポーン/i,
  chest: /chest-check|chest|チェスト/i,
  error: /error|exception|timeout|disconnect|kicked|refusing|エラー|切断/i
};
patterns.important = new RegExp(Object.values(patterns).map(r => r.source).join('|'), 'i');

const tabsEl = document.getElementById('tabs');
const logEl = document.getElementById('log');
const statusEl = document.getElementById('status');
const pauseBtn = document.getElementById('pause');
const autoscrollEl = document.getElementById('autoscroll');
const searchEl = document.getElementById('search');
const categoryEl = document.getElementById('category');

let source = 'journal';
let offset = null;
let paused = false;
let fetching = false;
let lines = [];
let fileSize = 0;
let fileMtime = null;
let targetInfo = {};
let lastUpdated = null;
let searchTimer = null;
const MAX_LINES = 8000;

for (const [name, label] of sources) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.dataset.source = name;
  button.onclick = () => switchSource(name);
  tabsEl.appendChild(button);
}

function lineClass(text) {
  const classes = ['line'];
  for (const name of ['death', 'stuck', 'skill', 'respawn', 'chest', 'error']) {
    if (patterns[name].test(text)) classes.push(name);
  }
  if (classes.length > 1) classes.push('important');
  return classes.join(' ');
}

function matches(text) {
  const category = categoryEl.value;
  if (category !== 'all' && !patterns[category].test(text)) return false;
  const query = searchEl.value.trim().toLowerCase();
  return !query || text.toLowerCase().includes(query);
}

function appendHighlighted(parent, text) {
  const query = searchEl.value.trim();
  if (!query) {
    parent.textContent = text;
    return;
  }
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  let pos = 0;
  while (pos < text.length) {
    const found = lowerText.indexOf(lowerQuery, pos);
    if (found < 0) break;
    if (found > pos) parent.appendChild(document.createTextNode(text.slice(pos, found)));
    const mark = document.createElement('mark');
    mark.textContent = text.slice(found, found + query.length);
    parent.appendChild(mark);
    pos = found + query.length;
  }
  if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)));
  if (pos === 0) parent.textContent = text;
}

function makeLine(text) {
  const div = document.createElement('div');
  div.className = lineClass(text);
  appendHighlighted(div, text || ' ');
  return div;
}

function nearBottom() {
  return logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 80;
}

function scrollToBottom() {
  logEl.scrollTop = logEl.scrollHeight;
}

function renderAll() {
  const fragment = document.createDocumentFragment();
  let shown = 0;
  for (const text of lines) {
    if (!matches(text)) continue;
    fragment.appendChild(makeLine(text));
    shown++;
  }
  logEl.replaceChildren(fragment);
  if (autoscrollEl.checked) scrollToBottom();
  updateStatus(shown);
}

function appendLines(newLines) {
  if (!newLines.length) return;
  const shouldScroll = autoscrollEl.checked && nearBottom();
  lines.push(...newLines);
  let trimmed = false;
  if (lines.length > MAX_LINES) {
    lines = lines.slice(-MAX_LINES);
    trimmed = true;
  }
  if (trimmed) {
    renderAll();
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const text of newLines) {
    if (matches(text)) fragment.appendChild(makeLine(text));
  }
  logEl.appendChild(fragment);
  if (shouldScroll) scrollToBottom();
  updateStatus();
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

function updateStatus(shownOverride) {
  const shown = shownOverride === undefined ? logEl.childElementCount : shownOverride;
  const sourceLabel = sources.find(([name]) => name === source)[1];
  const updated = lastUpdated ? lastUpdated.toLocaleTimeString('ja-JP') : '未取得';
  const modified = fileMtime ? new Date(fileMtime).toLocaleString('ja-JP') : '不明';
  statusEl.textContent =
    (paused ? '一時停止中' : '自動更新中') +
    ' / ' + sourceLabel +
    ' / 表示 ' + shown + '行（保持 ' + lines.length + '行）' +
    ' / ファイル ' + formatBytes(fileSize) +
    ' / 更新 ' + updated +
    ' / ログ最終更新 ' + modified + (targetInfo.MC_HOST ? ' / 接続先 ' + targetInfo.MC_HOST + ':' + (targetInfo.MC_PORT || '') : '');
}

function markActiveTab() {
  for (const button of tabsEl.children) {
    button.classList.toggle('active', button.dataset.source === source);
    button.setAttribute('aria-pressed', button.dataset.source === source ? 'true' : 'false');
  }
}

async function fetchLog() {
  if (paused || fetching || document.hidden) return;
  fetching = true;
  try {
    const params = new URLSearchParams({ source });
    if (offset !== null) params.set('offset', String(offset));
    const response = await fetch('/api/log?' + params.toString(), {
      headers: { 'x-gui-token': token },
      cache: 'no-store'
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const data = await response.json();
    if (data.source !== source) return;
    fileSize = data.size || 0;
    fileMtime = data.mtimeMs; targetInfo = data.target || {};
    lastUpdated = new Date();
    if (data.reset) {
      lines = [];
      logEl.replaceChildren();
    }
    offset = data.nextOffset;
    const newLines = data.text ? data.text.split(/\\r?\\n/) : [];
    if (newLines.length && newLines[newLines.length - 1] === '') newLines.pop();
    appendLines(newLines);
    updateStatus();
  } catch (error) {
    statusEl.textContent = '取得エラー: ' + error.message + '（自動で再試行します）';
  } finally {
    fetching = false;
  }
}

function switchSource(name) {
  source = name;
  offset = null;
  lines = [];
  fileSize = 0;
  fileMtime = null;
  logEl.replaceChildren();
  markActiveTab();
  statusEl.textContent = '読み込み中…';
  fetchLog();
}

pauseBtn.onclick = () => {
  paused = !paused;
  pauseBtn.textContent = paused ? '再開' : '一時停止';
  pauseBtn.classList.toggle('paused', paused);
  updateStatus();
  if (!paused) fetchLog();
};
autoscrollEl.onchange = () => { if (autoscrollEl.checked) scrollToBottom(); };
searchEl.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(renderAll, 150);
});
categoryEl.onchange = renderAll;
document.getElementById('reload').onclick = () => switchSource(source);
document.getElementById('clear').onclick = () => {
  lines = [];
  logEl.replaceChildren();
  updateStatus(0);
};

markActiveTab();
fetchLog();
setInterval(fetchLog, 1000);
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const send = (code, type, body) => {
    res.writeHead(code, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(body);
  };

  if (!isPrivateAddress(req.socket.remoteAddress)) {
    return send(403, 'text/plain; charset=utf-8', 'forbidden: LAN/Tailscale only');
  }
  if (!authed(req, url)) {
    return send(401, 'text/plain; charset=utf-8', 'unauthorized: open with the existing GUI token');
  }

  try {
    if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', html);
    if (url.pathname === '/api/log') {
      const source = url.searchParams.get('source') || 'journal';
      if (!SOURCES[source]) {
        return send(400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'unknown source' }));
      }
      const rawOffset = url.searchParams.get('offset');
      const data = SOURCES[source].journalUnit
        ? await readJournalChunk(source, rawOffset)
        : await readLogChunk(source, rawOffset === null ? null : Number(rawOffset));
      data.target = currentTarget(); return send(200, 'application/json; charset=utf-8', JSON.stringify(data));
    }
    return send(404, 'text/plain; charset=utf-8', 'not found');
  } catch (error) {
    return send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: String(error.message || error) }));
  }
});

server.listen(LOG_PORT, LOG_HOST, () => {
  console.log('bot log viewer listening', LOG_HOST, LOG_PORT);
});
