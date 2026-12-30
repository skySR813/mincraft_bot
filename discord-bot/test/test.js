'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseCommand, createHandler } = require('../src/commands');
const { makeAuthorizer, isValidIdList } = require('../src/auth');
const { buildInviteUrl, isValidClientId, INVITE_PERMISSIONS } = require('../src/invite');
const { classifyLoginError, loginWithRetry } = require('../src/login');
const { scanChunk } = require('../src/scan');
const { drawMap, drawMapCanvas, blockCategory, blockColor, shadeColor, BLOCK_COLORS } = require('../src/map');
const { fetchTerrain, loadTerrainCache, mergeTerrainCache, terrainIndex } = require('../src/terrain');
const { parseProcesses, createBotCtl } = require('../src/botctl');
const { agentBatch, agentRequest } = require('../src/agent-client');
const { startMockAgent } = require('./mock-agent');

test('parser: commands and aliases', () => {
  assert.deepEqual(parseCommand('!mc status'), { action: 'status' });
  assert.deepEqual(parseCommand('!mc 起動'), { action: 'start' });
  assert.deepEqual(parseCommand('!mc 退出'), { action: 'stop' });
  assert.deepEqual(parseCommand('!mc goto -216 46 296'), { action: 'goto', x: -216, y: 46, z: 296 });
  assert.deepEqual(parseCommand('!mc dig -14 18'), { action: 'digscan', cx: -14, cz: 18 });
  assert.deepEqual(parseCommand('!mc dig at -220 292'), { action: 'digscan', cx: -14, cz: 18 });
  assert.deepEqual(parseCommand('!mc dig stop'), { action: 'digstop' });
  assert.deepEqual(parseCommand('!mc dig resume'), { action: 'digresume' });
  assert.deepEqual(parseCommand('!mc map wide'), { action: 'map', view: 'wide' });
  assert.equal(parseCommand('hello').action, 'ignore');
  assert.equal(parseCommand('!mc goto a b c').action, 'error');
  assert.equal(parseCommand('!mc frobnicate').action, 'unknown');
});

test('auth: only allowlisted user+channel', () => {
  const auth = makeAuthorizer({
    DISCORD_ALLOWED_USER_IDS: '111,222',
    DISCORD_ALLOWED_CHANNEL_IDS: '999',
  });
  assert.equal(auth.isAllowed('111', '999'), true);
  assert.equal(auth.isAllowed('333', '999'), false);
  assert.equal(auth.isAllowed('111', '888'), false);
  assert.equal(makeAuthorizer({}).configured, false);
});

test('parseProcesses', () => {
  const ps = [
    '  101     1 node agent.js',
    '  100     1 bash ./start-agent.sh',
    '  200     1 java -Xms64M -jar ViaProxy.jar cli --bind-address 0.0.0.0:25568',
    '  300     1 node src/index.js',
  ].join('\n');
  const p = parseProcesses(ps);
  assert.deepEqual(p.agent.map((x) => x.pid), [101]);
  assert.deepEqual(p.wrapper.map((x) => x.pid), [100]);
  assert.deepEqual(p.viaproxy.map((x) => x.pid), [200]);
});

test('map PNG generation', () => {
  for (const view of ['near', 'wide']) {
    const png = drawMap({ view, botPos: { x: -220, y: -62, z: 292 }, selected: { cx: -14, cz: 18 } });
    assert.equal(png[0], 0x89);
    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.ok(png.length > 3000, `${view} png too small: ${png.length}`);
  }
  const noBot = drawMap({ view: 'near', botPos: null });
  assert.ok(noBot.length > 3000);
});

test('scan with mock agent: top, floor, protected, building', async () => {
  const mock = await startMockAgent();
  try {
    const batch = (reqs) => agentBatch(reqs, { port: mock.port, token: 'test', timeoutMs: 60000 });
    const s = await scanChunk(-14, 16, { batch });
    assert.equal(s.groundTop, 45);
    assert.equal(s.bedrockTop, -60);
    assert.equal(s.floor, -59);
    assert.equal(s.unscannable, false);
    const prot = s.protectedCells.map((c) => c[3]).sort();
    assert.deepEqual(prot, ['trial_spawner', 'vault']);
    assert.equal(s.verdict, 'warn'); // postponed chunk + protected cells
  } finally {
    mock.server.close();
  }
});

test('scan unscannable when not spawned (null blocks)', async () => {
  const mock = await startMockAgent({ spawned: false });
  try {
    const batch = (reqs) => agentBatch(reqs, { port: mock.port, token: 'test', timeoutMs: 60000 });
    const s = await scanChunk(-14, 18, { batch });
    assert.equal(s.unscannable, true);
    assert.equal(s.verdict, 'refuse');
  } finally {
    mock.server.close();
  }
});

function mockDeps(mock, overrides = {}) {
  const request = (cmd, params, opts) => agentRequest(cmd, params, { port: mock.port, token: 'test', ...opts });
  const botctl = {
    status: async () => ({
      agentRunning: true, agentPids: [101], wrapperPids: [100],
      viaproxyRunning: true, viaproxyListening: true,
      spawned: mock.state.spawned,
      observe: mock.state.spawned ? {
        position: mock.state.position, health: 20, food: 18,
        inventory: [{ name: 'netherite_pickaxe', count: 1 }],
      } : null,
      observeError: null,
      digState: { chunkX: -14, chunkZ: 18, yTop: -60, yBottom: -63, nextIndex: 723, dug: 420, skipped: 301 },
    }),
    digState: () => ({ chunkX: -14, chunkZ: 18, yTop: -60, yBottom: -63, nextIndex: 723 }),
    startBot: async () => ({ state: 'spawned', status: await botctl.status() }),
    stopBot: async () => ({ state: 'stopped', status: await botctl.status() }),
    restartBot: async () => ({ started: { state: 'spawned', status: await botctl.status() } }),
  };
  const guardCalls = [];
  const guardApi = {
    guardStatus: () => ({ running: false, job: null, logTail: [] }),
    startDigGuard: (job) => { guardCalls.push(job); return { ...job, floor: job.scan.floor, startedAt: 'now' }; },
    stopDigGuard: async () => ({ guardWasRunning: false, cancelled: false }),
  };
  const handler = createHandler({
    botctl,
    agentRequest: request,
    scanChunk: (cx, cz, deps) => scanChunk(cx, cz, {
      ...deps,
      batch: (reqs) => agentBatch(reqs, { port: mock.port, token: 'test', timeoutMs: 60000 }),
    }),
    guard: guardApi,
    terrain: {
      loadTerrainCache: () => null,
      fetchTerrain: async () => ({
        centerCx: -14, centerCz: 17, cells: [
          { x: -216, y: 45, z: 280, name: 'grass_block' },
          { x: -215, y: 44, z: 280, name: 'water' },
          { x: -214, y: 46, z: 280, name: 'oak_leaves' },
        ],
        unknown: 0, partial: false, totalColumns: 6400,
        fetchedAt: '2026-12-30T14:40:00.000Z',
      }),
      mergeTerrainCache: (fresh) => fresh,
      terrainIndex,
    },
    ...overrides,
  });
  return { handler, guardCalls, request };
}

test('dig flow: scan -> confirm -> guard start (mock)', async () => {
  const mock = await startMockAgent();
  try {
    const { handler, guardCalls } = mockDeps(mock);
    const ctx = { userId: '111', channelId: '999' };
    const scanReply = await handler.handleCommand('!mc dig -14 18', ctx);
    assert.match(scanReply.content, /掘削下限 y=-59/);
    assert.match(scanReply.content, /y=-53 層から再開/); // resume point above floor
    const btn = scanReply.components[0].components[0];
    assert.match(btn.custom_id, /^mc:diggo:/);
    assert.equal(btn.disabled, false);
    // another user cannot confirm
    const denied = await handler.handleInteraction(btn.custom_id, null, { userId: '222', channelId: '999' });
    assert.match(denied.content, /本人のみ/);
    assert.equal(guardCalls.length, 0);
    const go = await handler.handleInteraction(btn.custom_id, null, ctx);
    assert.match(go.content, /掘削を開始しました/);
    assert.equal(guardCalls.length, 1);
    assert.equal(guardCalls[0].cx, -14);
    assert.equal(guardCalls[0].startTop, -53);
    // game chat announcement was sent, no server command
    const says = mock.calls.filter((c) => c.cmd === 'say');
    assert.equal(says.length, 1);
    assert.ok(!says[0].text.startsWith('/'));
  } finally {
    mock.server.close();
  }
});

test('chat: server commands rejected', async () => {
  const mock = await startMockAgent();
  try {
    const { handler } = mockDeps(mock);
    const r = await handler.handleCommand('!mc chat /kill HelperBot', { userId: '111' });
    assert.match(r.content, /禁止/);
    assert.equal(mock.calls.filter((c) => c.cmd === 'say').length, 0);
    const ok = await handler.handleCommand('!mc chat こんにちは', { userId: '111' });
    assert.match(ok.content, /送信しました/);
  } finally {
    mock.server.close();
  }
});

test('goto bounds and modal', async () => {
  const mock = await startMockAgent();
  try {
    const { handler } = mockDeps(mock);
    const out = await handler.handleCommand('!mc goto 99999 64 0', { userId: '111' });
    assert.match(out.content, /範囲外/);
    const ok = await handler.handleModal('mc:coordsmodal', { x: '-216', y: '46', z: '296' }, { userId: '111' });
    assert.match(ok.content, /移動結果/);
    assert.deepEqual(mock.state.position, { x: -216, y: 46, z: 296 });
  } finally {
    mock.server.close();
  }
});

test('map reply has image + select menu; select shows actions', async () => {
  const mock = await startMockAgent();
  try {
    const { handler } = mockDeps(mock);
    const r = await handler.handleCommand('!mc map', { userId: '111' });
    assert.equal(r.files[0].name, 'chunk-map.png');
    assert.equal(r.files[0].buffer[0], 0x89);
    const select = r.components[0].components[0];
    assert.equal(select.custom_id, 'mc:selchunk');
    assert.ok(select.options.length >= 10 && select.options.length <= 25);
    const sel = await handler.handleInteraction('mc:selchunk', ['-14,18'], { userId: '111' });
    assert.match(sel.content, /チャンク \(-14,18\)/);
    const labels = sel.components[0].components.map((b) => b.label);
    assert.ok(labels.includes('ここへ移動'));
    assert.ok(labels.some((l) => l.includes('ここを掘る')));
  } finally {
    mock.server.close();
  }
});

test('botctl start: no double start, spawn wait, auto-resume off', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcbotctl-'));
  const agentDir = path.join(tmp, 'linux-agent');
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, 'autopilot_state.json'),
    JSON.stringify({ memory: { chunkDigAuto: true } }));
  const spawnedCmds = [];
  let observeCount = 0;
  const ctl = createBotCtl({
    paths: { agentDir, discordDir: tmp, viaproxyDir: tmp },
    exec: async () => ({ ok: true, stdout: '' }), // nothing running
    spawn: (cmd, args) => { spawnedCmds.push([cmd, args]); return { pid: 555, unref() {} }; },
    portListening: async () => true, // ViaProxy already up
    sleep: async () => {},
    agentRequest: async (cmd) => {
      if (cmd === 'observe') {
        observeCount++;
        if (observeCount < 3) throw new Error("Cannot read properties of undefined (reading 'getBlock')");
        return { position: { x: 0, y: 64, z: 0 }, health: 20, food: 20, dimension: 'minecraft:overworld', inventory: [] };
      }
      if (cmd === 'skillStatus') return { skills: [] };
      return { ok: true };
    },
  });
  const progress = [];
  const r = await ctl.startBot((t) => progress.push(t));
  assert.equal(r.state, 'spawned');
  assert.equal(r.autoResumeDisabled, true);
  assert.deepEqual(spawnedCmds.map((c) => c[0]), ['bash']);
  const state = JSON.parse(fs.readFileSync(path.join(agentDir, 'autopilot_state.json'), 'utf8'));
  assert.equal(state.memory.chunkDigAuto, false);
});

test('botctl start: already spawned / running-not-spawned', async () => {
  const mk = (observeImpl) => createBotCtl({
    exec: async () => ({ ok: true, stdout: '101 100 node agent.js\n100 1 bash ./start-agent.sh' }),
    spawn: () => { throw new Error('must not spawn'); },
    portListening: async () => true,
    sleep: async () => {},
    agentRequest: observeImpl,
  });
  const spawned = mk(async () => ({ position: { x: 0, y: 64, z: 0 }, health: 20, food: 20, dimension: 'minecraft:overworld', inventory: [] }));
  assert.equal((await spawned.startBot()).state, 'already-spawned');
  const notSpawned = mk(async () => { throw new Error('getBlock'); });
  assert.equal((await notSpawned.startBot()).state, 'running-not-spawned');
});

test('botctl stop: quit then confirm exit', async () => {
  let psCalls = 0;
  const ctl = createBotCtl({
    exec: async () => {
      psCalls++;
      // first status: running; afterwards: gone
      return { ok: true, stdout: psCalls <= 1 ? '101 100 node agent.js\n100 1 bash ./start-agent.sh' : '' };
    },
    portListening: async () => true,
    sleep: async () => {},
    agentRequest: async (cmd) => {
      if (cmd === 'observe') throw new Error('getBlock');
      return { ok: true };
    },
  });
  const r = await ctl.stopBot();
  assert.equal(r.state, 'stopped');
});


test('id list validation: snowflake numbers only', () => {
  assert.equal(isValidIdList('123456789012345678'), true);
  assert.equal(isValidIdList('123456789012345678,234567890123456789'), true);
  assert.equal(isValidIdList('Sky #3427'), false);
  assert.equal(isValidIdList('12345'), false);
  assert.equal(isValidIdList(''), false);
});

test('login retry: network timeout retries, intents does not', async () => {
  let calls = 0;
  const ok = await loginWithRetry(async () => {
    calls++;
    if (calls < 3) throw new Error('Connect Timeout Error (attempted address: discord.com:443, timeout: 10000ms)');
  }, { sleep: async () => {} });
  assert.equal(ok.ok, true);
  assert.equal(calls, 3);

  let calls2 = 0;
  const ng = await loginWithRetry(async () => {
    calls2++;
    throw new Error('Used disallowed intents');
  }, { sleep: async () => {} });
  assert.equal(ng.ok, false);
  assert.equal(ng.kind, 'intents');
  assert.equal(calls2, 1);
  assert.match(ng.message, /MESSAGE CONTENT INTENT/);
  assert.equal(classifyLoginError(new Error('Connect Timeout Error')), 'network');
});


test('auth: multiple users and channels (multi-server)', () => {
  const u1 = '111111111111111111';
  const u2 = '222222222222222222'; // friend
  const c1 = '333333333333333333'; // test server channel
  const c2 = '444444444444444444'; // friend server channel
  const auth = makeAuthorizer({
    DISCORD_ALLOWED_USER_IDS: `${u1}, ${u2}`,
    DISCORD_ALLOWED_CHANNEL_IDS: `${c1},${c2}`,
  });
  assert.equal(auth.isAllowed(u1, c1), true);
  assert.equal(auth.isAllowed(u2, c2), true);
  assert.equal(auth.isAllowed(u2, c1), true);
  assert.equal(auth.isAllowed('555555555555555555', c2), false); // stranger
  assert.equal(auth.isAllowed(u2, '666666666666666666'), false); // other channel
  assert.equal(auth.allowedUsers.size, 2);
  assert.equal(auth.allowedChannels.size, 2);
  // single-ID registration (backward compatible)
  const single = makeAuthorizer({
    DISCORD_ALLOWED_USER_IDS: u1,
    DISCORD_ALLOWED_CHANNEL_IDS: c1,
  });
  assert.equal(single.isAllowed(u1, c1), true);
  assert.equal(single.isAllowed(u2, c1), false);
});

test('invite URL: minimum permissions, bot scope, client id validation', () => {
  assert.equal(INVITE_PERMISSIONS, 3214336); // View+Send+History+Connect+Speak (voice join for !mc view)
  const url = buildInviteUrl('123456789012345678');
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, 'https://discord.com/oauth2/authorize');
  assert.equal(u.searchParams.get('client_id'), '123456789012345678');
  assert.equal(u.searchParams.get('permissions'), '3214336');
  assert.equal(u.searchParams.get('scope'), 'bot');
  assert.equal(isValidClientId('123456789012345678'), true);
  assert.equal(isValidClientId('not-a-number'), false);
  assert.throws(() => buildInviteUrl('Sky #3427'), /Client ID/);
  assert.throws(() => buildInviteUrl(''), /Client ID/);
});

const { createMuseQueue, validateRequestText } = require('../src/muse-queue');

test('muse queue: ask appends request with snapshot, status shows pending', async () => {
  const mock = await startMockAgent();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-muse-'));
  try {
    const museQueue = createMuseQueue({ dir: tmp });
    const { handler } = mockDeps(mock, { museQueue });
    const ctx = { userId: '111', userName: 'friend', guildId: 'g1', channelId: '999' };
    const r = await handler.handleCommand('!mc ask 近くの家を壊さずに掘れる場所を探して', ctx);
    assert.match(r.content, /Museへ送りました/);
    assert.ok(r.museRequestId);
    const pending = museQueue.pendingRequests();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, r.museRequestId);
    assert.equal(pending[0].userName, 'friend');
    assert.equal(pending[0].guildId, 'g1');
    assert.equal(pending[0].channelId, '999');
    assert.equal(pending[0].snapshot.spawned, true);
    assert.match(pending[0].snapshot.statusText, /入場中/);
    const st = await handler.handleCommand('!mc ask status', ctx);
    assert.match(st.content, /未処理 1件/);
    assert.match(st.content, /受付済み/);
    // alias + muse subcommand parse
    assert.deepEqual(parseCommand('!mc muse テスト'), { action: 'ask', text: 'テスト' });
    assert.deepEqual(parseCommand('!mc ask status'), { action: 'askstatus' });
  } finally {
    mock.server.close();
  }
});

test('muse queue: server commands and secrets rejected, nothing queued', async () => {
  const mock = await startMockAgent();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-muse-'));
  try {
    const museQueue = createMuseQueue({ dir: tmp });
    const { handler } = mockDeps(mock, { museQueue });
    const ctx = { userId: '111', channelId: '999' };
    const r1 = await handler.handleCommand('!mc ask /kill HelperBot して', ctx);
    assert.match(r1.content, /サーバーコマンド/);
    const fakeToken = 'a'.repeat(24) + '.' + 'b'.repeat(6) + '.' + 'c'.repeat(30);
    const r2 = await handler.handleCommand(`!mc ask トークンは ${fakeToken} です`, ctx);
    assert.match(r2.content, /秘密情報/);
    const r3 = await handler.handleCommand('!mc ask password=hunter2secret', ctx);
    assert.match(r3.content, /秘密情報/);
    assert.equal(museQueue.listRequests().length, 0);
    assert.equal(validateRequestText('').ok, false);
    assert.equal(validateRequestText('x'.repeat(1001)).ok, false);
    assert.equal(validateRequestText('岩盤の近くで詰まったらどうすればいい？').ok, true);
  } finally {
    mock.server.close();
  }
});

test('muse outbox: reply posted once to original channel, dedup, allowlist', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-muse-'));
  const q = createMuseQueue({ dir: tmp });
  const req = q.appendRequest({
    userId: '111', userName: 'friend', guildId: 'g1', channelId: '999',
    text: '特殊な要求', snapshot: null,
  });
  q.appendReply({ id: req.id, status: 'question', text: 'どの範囲まで掘ってよいですか？' });
  const sent = [];
  const send = async (channelId, content) => { sent.push([channelId, content]); };
  const allowed = (c) => c === '999';
  assert.equal(await q.postPendingReplies(send, allowed), 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], '999');
  assert.match(sent[0][1], /Museからの返答/);
  assert.match(sent[0][1], /回答待ち/);
  assert.match(sent[0][1], /<@111>/);
  // second run: no duplicate
  assert.equal(await q.postPendingReplies(send, allowed), 0);
  assert.equal(sent.length, 1);
  // status transitions: question -> done
  assert.equal(q.listRequests()[0].status, 'question');
  q.appendReply({ id: req.id, status: 'done', text: '対応しました' });
  assert.equal(q.listRequests()[0].status, 'done');
  assert.equal(q.pendingRequests().length, 0);
  assert.equal(await q.postPendingReplies(send, allowed), 1);
  // reply for a non-allowlisted channel is skipped, not posted
  const req2 = q.appendRequest({
    userId: '222', userName: 'x', guildId: 'g2', channelId: '888',
    text: '別の要求', snapshot: null,
  });
  q.appendReply({ id: req2.id, status: 'done', text: 'done' });
  assert.equal(await q.postPendingReplies(send, allowed), 0);
  assert.equal(sent.length, 2);
});


test('terrain fetch: top block per column, unloaded columns unknown', async () => {
  // Fake world: grass plain y=45, a pit column down to stone y=20,
  // a house roof (oak_planks y=50) over air, water pond, unloaded strip.
  const world = (x, y, z) => {
    if (x >= -212) return null; // unloaded chunk strip
    if (x === -220 && z === 280) return y === 20 ? 'stone' : (y < 20 ? 'stone' : 'air');
    if (x === -219 && z === 280) return y === 50 ? 'oak_planks' : (y === 45 ? 'grass_block' : (y < 45 ? 'dirt' : 'air'));
    if (x === -218 && z === 280) return y === 44 ? 'water' : (y < 44 ? 'sand' : 'air');
    if (x === -217 && z === 280) return y === 48 ? 'oak_leaves' : (y === 45 ? 'grass_block' : (y < 45 ? 'dirt' : 'air'));
    return y === 45 ? 'grass_block' : (y < 45 ? 'dirt' : 'air');
  };
  const batch = async (reqs) => reqs.map((r) => ({
    ok: true, result: { x: r.x, y: r.y, z: r.z, name: world(r.x, r.y, r.z) },
  }));
  const t = await fetchTerrain(
    { centerCx: -14, centerCz: 17, chunkRadius: 0, timeoutMs: 30000 },
    { batch },
  );
  const byKey = terrainIndex(t.cells);
  assert.equal(byKey.get('-220,280').name, 'stone');
  assert.equal(byKey.get('-220,280').y, 20); // pit floor found
  assert.equal(byKey.get('-219,280').name, 'oak_planks'); // roof top, walked up
  assert.equal(byKey.get('-219,280').y, 50);
  assert.equal(byKey.get('-218,280').name, 'water');
  assert.equal(byKey.get('-217,280').name, 'oak_leaves');
  assert.equal(byKey.get('-216,280').name, 'grass_block');
  assert.ok(t.unknown > 0); // unloaded strip counted, not painted as terrain
  assert.ok(t.queries < t.totalColumns * 40, `too many queries: ${t.queries}`);
});

test('terrain cache: merge accumulates and persists', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-terrain-'));
  const file = path.join(tmp, 'terrain-cache.json');
  mergeTerrainCache({
    centerCx: -14, centerCz: 17, fetchedAt: '2026-12-30T00:00:00.000Z',
    cells: [{ x: -216, y: 45, z: 280, name: 'grass_block' }],
  }, file);
  const merged = mergeTerrainCache({
    centerCx: -13, centerCz: 17, fetchedAt: '2026-12-30T01:00:00.000Z',
    cells: [
      { x: -216, y: 44, z: 280, name: 'dirt' }, // updated
      { x: -200, y: 45, z: 280, name: 'sand' }, // new area accumulates
    ],
  }, file);
  assert.equal(merged.cells.length, 2);
  const loaded = loadTerrainCache(file);
  assert.equal(loaded.fetchedAt, '2026-12-30T01:00:00.000Z');
  assert.equal(terrainIndex(loaded.cells).get('-216,280').name, 'dirt');
  assert.equal(loadTerrainCache(path.join(tmp, 'missing.json')), null);
});

test('map terrain colours, shading, unknown hatch, legend', () => {
  assert.equal(blockCategory('grass_block'), 'grass');
  assert.equal(blockCategory('water'), 'water');
  assert.equal(blockCategory('lava'), 'lava');
  assert.equal(blockCategory('oak_leaves'), 'leaves');
  assert.equal(blockCategory('oak_log'), 'log');
  assert.equal(blockCategory('oak_planks'), 'building');
  assert.equal(blockCategory('chest'), 'protected');
  assert.equal(blockCategory('trial_spawner'), 'protected');
  assert.equal(blockCategory('bedrock'), 'bedrock');
  assert.equal(blockCategory('deepslate'), 'deepslate');
  // slope shading: higher than neighbours is brighter, lower is darker
  const base = blockColor('grass_block');
  assert.ok(shadeColor(base, 50, 45, 45)[1] > base[1]);
  assert.ok(shadeColor(base, 40, 45, 45)[1] < base[1]);

  const cells = [];
  for (let z = 272; z < 288; z++) {
    for (let x = -224; x < -208; x++) {
      cells.push({ x, y: 45, z, name: x < -216 ? 'grass_block' : 'water' });
    }
  }
  cells.push({ x: -220, y: 46, z: 280, name: 'chest' });
  const canvas = drawMapCanvas({
    view: 'near', botPos: { x: -216.5, y: 46, z: 280.5 },
    selected: { cx: -14, cz: 17 },
    terrain: terrainIndex(cells),
    terrainMeta: { fetchedAt: '2026-12-30T14:40:00.000Z', cached: false, partial: false },
  });
  const png = canvas.toPNG();
  assert.equal(png[0], 0x89);
  assert.ok(canvas.terrainCoverage > 0 && canvas.terrainCoverage < 0.2);
  // sample pixels: grass area vs water area must differ and match palette
  const px = (x, y) => {
    const i = (y * canvas.width + x) * 4;
    return [canvas.px[i], canvas.px[i + 1], canvas.px[i + 2]];
  };
  // near view: marginL=44, marginT=56, cell=72; chunk(-14,17) at col5,row3
  const chunkX = 44 + 5 * 72;
  const chunkY = 56 + 3 * 72;
  const grassPx = px(chunkX + 10, chunkY + 50);
  const waterPx = px(chunkX + 66, chunkY + 50);
  assert.deepEqual(grassPx, BLOCK_COLORS.grass);
  assert.deepEqual(waterPx, BLOCK_COLORS.water);
  // no-terrain fallback still renders and reports zero coverage
  const empty = drawMapCanvas({ view: 'near', botPos: null, terrain: null });
  assert.equal(empty.terrainCoverage, 0);
  assert.ok(empty.toPNG().length > 3000);
});

test('map reply: terrain note, cache fallback when bot offline', async () => {
  const mock = await startMockAgent();
  try {
    const { handler } = mockDeps(mock);
    const r = await handler.handleCommand('!mc map', { userId: '111' });
    assert.match(r.content, /地形チャンク地図/);
    assert.match(r.content, /最上位ブロックを色分け/);
    assert.match(r.content, /枠の色が掘削ステータス/);
    assert.equal(r.files[0].buffer[0], 0x89);
  } finally {
    mock.server.close();
  }
  // offline + cache
  const mock2 = await startMockAgent({ spawned: false });
  try {
    const cacheCells = [{ x: -216, y: 45, z: 280, name: 'grass_block' }];
    const { handler } = mockDeps(mock2, {
      terrain: {
        loadTerrainCache: () => ({
          fetchedAt: '2026-12-30T14:40:00.000Z', centerCx: -14, centerCz: 17, cells: cacheCells,
        }),
        fetchTerrain: async () => { throw new Error('must not fetch while offline'); },
        mergeTerrainCache: (f) => f,
        terrainIndex,
      },
    });
    const r = await handler.handleCommand('!mc map', { userId: '111' });
    assert.match(r.content, /キャッシュ地形/);
    assert.match(r.content, /最終取得/);
  } finally {
    mock2.server.close();
  }
  // offline + no cache: explicit no-data note
  const mock3 = await startMockAgent({ spawned: false });
  try {
    const { handler } = mockDeps(mock3, {
      terrain: {
        loadTerrainCache: () => null,
        fetchTerrain: async () => { throw new Error('must not fetch while offline'); },
        mergeTerrainCache: (f) => f,
        terrainIndex,
      },
    });
    const r = await handler.handleCommand('!mc map', { userId: '111' });
    assert.match(r.content, /地形未取得（Bot未入場/);
  } finally {
    mock3.server.close();
  }
});


const { createViewManager, viewerLinks } = require('../src/view');

test('parser: view / stream / view stop', () => {
  assert.deepEqual(parseCommand('!mc view'), { action: 'view' });
  assert.deepEqual(parseCommand('!mc stream'), { action: 'view' });
  assert.deepEqual(parseCommand('!mc 視点'), { action: 'view' });
  assert.deepEqual(parseCommand('!mc view stop'), { action: 'viewstop' });
  assert.match(viewerLinks('100.103.246.15'), /:3007/);
  assert.match(viewerLinks('100.103.246.15'), /:3008/);
});

test('view manager: no voice channel, permission guide, join+stop, periodic update', async () => {
  let joined = null;
  let destroyed = 0;
  const posts = [];
  let intervalFn = null;
  const vm = createViewManager({
    joinVoice: async (opts) => { joined = opts; return { destroy: () => { destroyed++; } }; },
    intervalMs: 60000,
    setInterval: (fn) => { intervalFn = fn; return { unref() {} }; },
    clearInterval: () => {},
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
  });
  // not in a voice channel
  let r = await vm.start({ guildId: 'g1', voiceChannel: null });
  assert.equal(r.ok, false);
  assert.match(r.message, /ボイスチャンネルへ入ってから/);
  assert.match(r.message, /映像配信（Go Live）ができない/);
  // missing Connect permission
  r = await vm.start({
    guildId: 'g1', voiceChannel: { id: 'v1', name: 'vc' },
    botPermissions: { view: true, connect: false, speak: false },
  });
  assert.equal(r.ok, false);
  assert.match(r.message, /接続（Connect）/);
  assert.equal(joined, null);
  // successful join (muted alternative: viewer links + periodic updates)
  r = await vm.start({
    guildId: 'g1', voiceChannel: { id: 'v1', name: 'vc' },
    adapterCreator: () => {},
    botPermissions: { view: true, connect: true, speak: true },
    postUpdate: async (payload) => { posts.push(payload); },
    makeUpdate: async () => ({ content: 'update' }),
  });
  assert.equal(r.ok, true);
  assert.equal(joined.channelId, 'v1');
  assert.match(r.message, /参加しました/);
  assert.match(r.message, /3007/);
  assert.match(r.message, /view stop/);
  await intervalFn();
  assert.equal(posts.length, 1);
  const stopped = vm.stop('g1');
  assert.equal(stopped.stopped, true);
  assert.equal(destroyed, 1);
  assert.equal(vm.stop('g1').stopped, false);
});

test('view command via handler: join then stop', async () => {
  const mock = await startMockAgent({ spawned: false });
  try {
    let destroyed = 0;
    const { handler } = mockDeps(mock, {
      viewDeps: {
        joinVoice: async () => ({ destroy: () => { destroyed++; } }),
        intervalMs: 0, maxMs: 0,
      },
    });
    const ctx = {
      userId: '111', guildId: 'g9',
      voiceChannel: { id: 'v9', name: '配信部屋' },
      voiceAdapterCreator: () => {},
      botVoicePermissions: { view: true, connect: true, speak: true },
      postUpdate: async () => {},
    };
    const r = await handler.handleCommand('!mc view', ctx);
    assert.equal(r.viewOk, true);
    assert.match(r.content, /配信部屋/);
    const r2 = await handler.handleCommand('!mc view stop', ctx);
    assert.match(r2.content, /退出しました/);
    assert.equal(destroyed, 1);
  } finally {
    mock.server.close();
  }
});


test('map recentres on bot outside recorded area (local test world)', () => {
  const { drawMapCanvas } = require('../src/map');
  const cells = [];
  for (let x = 48; x < 64; x++) for (let z = 0; z < 16; z++) {
    cells.push({ x, y: 0, z, name: 'grass_block' });
  }
  const c = drawMapCanvas({
    view: 'near', botPos: { x: 55.5, y: 1, z: 7.5 }, selected: { cx: 3, cz: 0 },
    terrain: terrainIndex(cells),
    terrainMeta: { fetchedAt: '2026-12-30T14:54:00.000Z', cached: false, partial: false },
  });
  assert.ok(c.terrainCoverage > 0, `coverage ${c.terrainCoverage}`);
});
