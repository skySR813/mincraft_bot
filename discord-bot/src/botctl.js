'use strict';
// Minecraft Bot process control for Discord: start (ViaProxy + agent,
// wait for spawn), stop (quit, confirm process exit), restart, status.
// Never double-starts. On start, saved chunk-dig auto-resume is disabled
// first so the bot waits for instructions instead of wandering off.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { agentRequest } = require('./agent-client');

const HOME = process.env.HOME || '/home/mynas';
const PATHS = {
  agentDir: process.env.MC_AGENT_DIR || path.join(HOME, 'mc-ros-prototype/linux-agent'),
  discordDir: path.resolve(__dirname, '..'),
  viaproxyDir: process.env.MC_VIAPROXY_DIR || path.join(HOME, 'viaproxy'),
};
const VIAPROXY_ARGS = [
  '-Xms64M', '-Xmx512M', '-jar', 'ViaProxy.jar', 'cli',
  '--bind-address', '0.0.0.0:25568',
  '--target-address', 'dismissed-ems.tun.ply.gg:25565',
  '--auth-method', 'ACCOUNT',
  '--minecraft-account-index', '0',
  '--proxy-online-mode', 'false',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defaultExec(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000 }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout || '') });
    });
  });
}

function parseProcesses(psOutput) {
  const agent = [];
  const wrapper = [];
  const viaproxy = [];
  for (const line of String(psOutput).split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const args = m[3];
    if (/(^|\/)node\s+agent\.js(\s|$)/.test(args) || args === 'node agent.js') agent.push({ pid, ppid, args });
    else if (/start-agent\.sh/.test(args) && !/grep/.test(args)) wrapper.push({ pid, ppid, args });
    else if (/ViaProxy\.jar/.test(args)) viaproxy.push({ pid, ppid, args });
  }
  return { agent, wrapper, viaproxy };
}

function portListening(port, host = '127.0.0.1', timeoutMs = 1200) {
  return new Promise((resolve) => {
    const sock = net.createConnection(port, host);
    const timer = setTimeout(() => { sock.destroy(); resolve(false); }, timeoutMs);
    sock.on('connect', () => { clearTimeout(timer); sock.end(); resolve(true); });
    sock.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

function createBotCtl(deps = {}) {
  const exec = deps.exec || defaultExec;
  const spawnFn = deps.spawn || spawn;
  const request = deps.agentRequest || agentRequest;
  const paths = { ...PATHS, ...(deps.paths || {}) };
  const sleepFn = deps.sleep || sleep;
  const portCheck = deps.portListening || portListening;

  async function processes() {
    const r = await exec('ps', ['-eo', 'pid,ppid,args']);
    return parseProcesses(r.stdout);
  }

  // observe succeeds only after spawn (before that the agent errors
  // because the world is not loaded). A running process / open TCP
  // connection is NOT proof of spawn.
  async function observeState() {
    try {
      const o = await request('observe', {}, { timeoutMs: 8000 });
      const spawned = !!o && o.health !== null && o.health !== undefined && !!o.dimension;
      return { spawned, observe: spawned ? o : null, error: spawned ? null : 'not spawned yet' };
    } catch (e) {
      return { spawned: false, observe: null, error: String(e.message || e) };
    }
  }

  function digState() {
    try {
      return JSON.parse(fs.readFileSync(path.join(paths.agentDir, 'chunk_dig_state.json'), 'utf8'));
    } catch (_) { return null; }
  }

  async function status() {
    const procs = await processes();
    const viaListening = await portCheck(25568);
    const obs = procs.agent.length ? await observeState() : { spawned: false, observe: null, error: 'agent not running' };
    return {
      agentRunning: procs.agent.length > 0,
      agentPids: procs.agent.map((p) => p.pid),
      wrapperPids: procs.wrapper.map((p) => p.pid),
      viaproxyRunning: procs.viaproxy.length > 0,
      viaproxyListening: viaListening,
      spawned: obs.spawned,
      observe: obs.observe,
      observeError: obs.error,
      digState: digState(),
    };
  }

  // Disable saved chunk-dig auto-resume before starting, so Discord
  // start = enter server and wait for instructions. Only edits the
  // state file while the agent is stopped; keeps a backup.
  function disableAutoResume() {
    const file = path.join(paths.agentDir, 'autopilot_state.json');
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && data.memory && data.memory.chunkDigAuto) {
        fs.copyFileSync(file, `${file}.bak-discord-${Date.now()}`);
        data.memory.chunkDigAuto = false;
        fs.writeFileSync(file, JSON.stringify(data));
        return true;
      }
    } catch (_) {}
    return false;
  }

  function spawnDetached(cmd, args, cwd, logFile) {
    const out = fs.openSync(logFile, 'a');
    const child = spawnFn(cmd, args, {
      cwd, detached: true, stdio: ['ignore', out, out],
    });
    if (child.unref) child.unref();
    return child;
  }

  async function ensureViaProxy(progress) {
    if (await portCheck(25568)) return { started: false };
    progress('ViaProxyが止まっているので起動します…');
    spawnDetached('java', VIAPROXY_ARGS, paths.viaproxyDir,
      path.join(paths.discordDir, 'viaproxy-out.log'));
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      await sleepFn(3000);
      if (await portCheck(25568)) {
        progress('ViaProxy起動を確認しました（25568番）');
        return { started: true };
      }
    }
    throw new Error('ViaProxyが90秒以内に起動しませんでした');
  }

  async function startBot(progress = () => {}) {
    const st = await status();
    if (st.agentRunning && st.spawned) {
      return { state: 'already-spawned', status: st };
    }
    if (st.agentRunning && !st.spawned) {
      return { state: 'running-not-spawned', status: st };
    }
    await ensureViaProxy(progress);
    const disabled = disableAutoResume();
    if (disabled) progress('保存済み掘削の自動再開を無効化しました（指示待ちで起動します）');
    progress('Minecraft Botを起動します…');
    spawnDetached('bash', ['./start-agent.sh'], paths.agentDir,
      path.join(paths.discordDir, 'agent-out.log'));
    const deadline = Date.now() + 180000;
    let lastError = null;
    while (Date.now() < deadline) {
      await sleepFn(3000);
      const obs = await observeState();
      if (obs.spawned) {
        // Belt and braces: stop any auto-resumed work, wait for orders.
        let autoDigStopped = false;
        try {
          const skills = await request('skillStatus', {}, { timeoutMs: 8000 });
          const dig = (skills.skills || []).find((s) => s.name === 'chunk_dig' && s.status === 'running');
          if (dig) {
            await request('cancelSkill', { skillId: dig.id }, { timeoutMs: 8000 });
            autoDigStopped = true;
          }
          await request('setMemory', { memory: { chunkDigAuto: false } }, { timeoutMs: 8000 });
          await request('stop', {}, { timeoutMs: 8000 });
        } catch (_) {}
        const after = await status();
        progress('スポーンを確認しました');
        return { state: 'spawned', status: after, autoResumeDisabled: disabled, autoDigStopped };
      }
      lastError = obs.error;
    }
    const after = await status();
    return { state: 'spawn-timeout', status: after, lastError };
  }

  async function waitGone(pids, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const procs = await processes();
      const alive = [...procs.agent, ...procs.wrapper].map((p) => p.pid);
      if (!pids.some((pid) => alive.includes(pid))) return true;
      await sleepFn(1000);
    }
    return false;
  }

  async function stopBot(progress = () => {}) {
    const st = await status();
    if (!st.agentRunning && !st.wrapperPids.length) {
      return { state: 'already-stopped', status: st };
    }
    const pids = [...st.agentPids, ...st.wrapperPids];
    progress('サーバーから退出させます…');
    try { await request('quit', {}, { timeoutMs: 8000 }); } catch (_) {}
    if (await waitGone(pids, 30000)) {
      return { state: 'stopped', status: await status() };
    }
    // Fallback: kill wrapper first so it cannot restart the agent.
    progress('通常退出で止まらないため、プロセスを終了します…');
    for (const pid of [...st.wrapperPids, ...st.agentPids]) {
      try { process.kill(pid, 'SIGTERM'); } catch (_) {}
    }
    if (await waitGone(pids, 15000)) {
      return { state: 'stopped-forced', status: await status() };
    }
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    }
    await waitGone(pids, 10000);
    return { state: 'stopped-killed', status: await status() };
  }

  async function restartBot(progress = () => {}) {
    const stopped = await stopBot(progress);
    progress('再起動します…');
    const started = await startBot(progress);
    return { stopped, started };
  }

  return { status, startBot, stopBot, restartBot, processes, observeState, digState, disableAutoResume };
}

module.exports = { createBotCtl, parseProcesses, portListening, PATHS, VIAPROXY_ARGS };
