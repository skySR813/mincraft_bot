'use strict';
// Existing Minecraft agent control channel (127.0.0.1:3210).
// The agent token is read from ../linux-agent/agent.env and never printed.
const fs = require('fs');
const net = require('net');
const path = require('path');

const DEFAULTS = {
  host: process.env.AGENT_HOST || '127.0.0.1',
  port: Number(process.env.AGENT_PORT || 3210),
  tokenFile: process.env.AGENT_TOKEN_FILE
    || path.resolve(__dirname, '../../linux-agent/agent.env'),
};

function readAgentToken(tokenFile = DEFAULTS.tokenFile) {
  const text = fs.readFileSync(tokenFile, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0 && line.slice(0, i) === 'AGENT_TOKEN') return line.slice(i + 1).trim();
  }
  throw new Error('AGENT_TOKEN not found in agent.env');
}

// Send many requests over one socket (pipelined). The agent answers each
// line with {id, ok, result|error}; a leading hello line has no id.
// Resolves to an array aligned with `requests`; each entry is
// {ok:true, result} or {ok:false, error}. Rejects only on
// connection/timeout failure, not on a single failed request.
function agentBatch(requests, opts = {}) {
  const host = opts.host || DEFAULTS.host;
  const port = opts.port || DEFAULTS.port;
  const timeoutMs = opts.timeoutMs || 120000;
  const token = opts.token !== undefined ? opts.token : readAgentToken(opts.tokenFile);
  return new Promise((resolve, reject) => {
    const results = new Array(requests.length);
    let remaining = requests.length;
    if (!remaining) return resolve(results);
    const sock = net.createConnection(port, host);
    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`agent timeout (${timeoutMs}ms, ${remaining} requests left)`));
    }, timeoutMs);
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.end();
      fn(val);
    };
    sock.on('connect', () => {
      const lines = requests.map((r, i) => JSON.stringify({ id: i, token, ...r }));
      sock.write(lines.join('\n') + '\n');
    });
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let res;
        try { res = JSON.parse(line); } catch (_) { continue; }
        if (res.id === undefined || res.id === null) continue; // hello / broadcast
        const i = Number(res.id);
        if (!(i >= 0 && i < requests.length) || results[i]) continue;
        results[i] = res.ok === false || res.error
          ? { ok: false, error: String(res.error || 'agent error') }
          : { ok: true, result: res.result !== undefined ? res.result : res };
        remaining -= 1;
        if (remaining === 0) done(resolve, results);
      }
    });
    sock.on('error', (e) => done(reject, e));
    sock.on('close', () => {
      if (!settled && remaining > 0) {
        done(reject, new Error(`agent connection closed (${remaining} requests left)`));
      }
    });
  });
}

async function agentRequest(cmd, params = {}, opts = {}) {
  const [res] = await agentBatch([{ cmd, ...params }], {
    timeoutMs: 30000,
    ...opts,
  });
  if (!res.ok) throw new Error(res.error);
  return res.result;
}

module.exports = { agentRequest, agentBatch, readAgentToken, DEFAULTS };
