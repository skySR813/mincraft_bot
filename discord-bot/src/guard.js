'use strict';
// Digging job runner: spawns discord_guard.py, which reuses the proven
// external guard (openpit_guard2.dig_chunk): layer-by-layer 16x16,
// protected cells split out, bedrock floor enforced, stall escape with
// a few blocks only, no-pickaxe stop. The guard keeps running even if
// the Discord bot restarts; its pid is kept in dig-job.json so a later
// Discord command can still stop it.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { agentRequest } = require('./agent-client');

const DISCORD_DIR = path.resolve(__dirname, '..');
const JOB_FILE = path.join(DISCORD_DIR, 'dig-job.json');
const GUARD_LOG = path.join(DISCORD_DIR, 'dig-guard.log');

function readJob() {
  try { return JSON.parse(fs.readFileSync(JOB_FILE, 'utf8')); } catch (_) { return null; }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

function guardStatus() {
  const job = readJob();
  if (!job) return { running: false, job: null, logTail: [] };
  let logTail = [];
  try {
    logTail = fs.readFileSync(GUARD_LOG, 'utf8').trim().split('\n').slice(-5);
  } catch (_) {}
  return { running: pidAlive(job.pid), job, logTail };
}

// scan: result of scanChunk(). startTop: layer to begin from
// (<= scan.groundTop; lower when resuming a partly dug chunk).
function startDigGuard({ cx, cz, scan, startTop }, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const existing = guardStatus();
  if (existing.running) {
    throw new Error(`掘削ガードが既に実行中です（chunk ${existing.job.cx},${existing.job.cz}）。先に !mc dig stop で止めてください`);
  }
  const job = {
    cx, cz,
    top: startTop,
    groundTop: scan.groundTop,
    floor: scan.floor,
    cells: scan.protectedCells,
    building: scan.building,
    startedAt: new Date().toISOString(),
    pid: null,
  };
  fs.writeFileSync(JOB_FILE, JSON.stringify(job, null, 1));
  const out = fs.openSync(GUARD_LOG, 'a');
  const child = spawnFn('python3', [path.join(DISCORD_DIR, 'discord_guard.py'), JOB_FILE], {
    cwd: DISCORD_DIR, detached: true, stdio: ['ignore', out, out],
  });
  job.pid = child.pid;
  fs.writeFileSync(JOB_FILE, JSON.stringify(job, null, 1));
  if (child.unref) child.unref();
  return job;
}

async function stopDigGuard(deps = {}) {
  const request = deps.agentRequest || agentRequest;
  const st = guardStatus();
  let killed = false;
  if (st.running) {
    try { process.kill(st.job.pid, 'SIGTERM'); killed = true; } catch (_) {}
  }
  // Also cancel the in-agent chunk_dig skill and disable auto-resume,
  // so digging really stops even if the guard was already gone.
  let cancelled = false;
  try {
    const skills = await request('skillStatus', {}, { timeoutMs: 8000 });
    const dig = (skills.skills || []).find((s) => s.name === 'chunk_dig' && s.status === 'running');
    if (dig) {
      await request('cancelSkill', { skillId: dig.id }, { timeoutMs: 8000 });
      cancelled = true;
    }
    await request('setMemory', { memory: { chunkDigAuto: false } }, { timeoutMs: 8000 });
  } catch (_) {}
  return { guardWasRunning: st.running, killed, cancelled, job: st.job };
}

module.exports = { startDigGuard, stopDigGuard, guardStatus, readJob, JOB_FILE, GUARD_LOG };
