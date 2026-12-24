'use strict';
// Existing Minecraft agent control channel (127.0.0.1:3210).
// The agent token is read from ../linux-agent/agent.env and never printed.
const fs = require('fs');
const net = require('net');
const path = require('path');

function readAgentToken() {
  const envPath = path.resolve(__dirname, '../../linux-agent/agent.env');
  const text = fs.readFileSync(envPath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0 && line.slice(0, i) === 'AGENT_TOKEN') return line.slice(i + 1).trim();
  }
  throw new Error('AGENT_TOKEN not found in linux-agent/agent.env');
}

function agentRequest(cmd, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const token = readAgentToken();
    const sock = net.createConnection(3210, '127.0.0.1');
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('agent timeout')); }, timeoutMs);
    sock.on('connect', () => sock.write(JSON.stringify({ cmd, token, ...params }) + '\n'));
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      sock.end();
      try {
        const res = JSON.parse(buf.slice(0, nl));
        if (res.ok === false || res.error) reject(new Error(String(res.error || 'agent error')));
        else resolve(res.result !== undefined ? res.result : res);
      } catch (e) { reject(e); }
    });
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

module.exports = { agentRequest };
