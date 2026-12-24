'use strict';
/* Connection-test server: does NOT create a Mineflayer bot or join Minecraft. */
const fs = require('fs');
const net = require('net');
const path = require('path');

const envPath = path.join(__dirname, 'agent.env');
for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const port = Number(process.env.AGENT_PORT || 3210);
const bind = process.env.AGENT_BIND || '0.0.0.0';
const token = process.env.AGENT_TOKEN || '';
const radius = 16;

function observation() {
  const cells = [];
  for (let z = -radius; z <= radius; z++) {
    for (let x = -radius; x <= radius; x++) {
      cells.push({ x, y: 64, z, below: 'grass_block', feet: 'air', head: 'air', cost: 1 });
    }
  }
  return {
    type: 'observation', timestamp: Date.now(), testMode: true,
    position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 },
    yaw: 0, pitch: 0, health: 20, food: 20, oxygen: 20, timeOfDay: 1000,
    isSleeping: false, onGround: true, feetBlock: 'air', headBlock: 'air',
    inventory: [], entities: [],
    map: { radius, center: { x: 0, y: 64, z: 0 }, cells },
  };
}

const server = net.createServer(sock => {
  const remote = `${sock.remoteAddress}:${sock.remotePort}`;
  console.log(`${new Date().toISOString()} connected ${remote}`);
  sock.setEncoding('utf8');
  let buf = '';
  sock.write(JSON.stringify({ type: 'hello', agent: 'minecraft-ros2-prototype-test', radius }) + '\n');
  sock.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let req;
      try { req = JSON.parse(line); } catch (_) {
        sock.write(JSON.stringify({ ok: false, error: 'bad json' }) + '\n'); continue;
      }
      console.log(`${new Date().toISOString()} request cmd=${req.cmd} from ${remote}`);
      if (token && req.token !== token) {
        sock.write(JSON.stringify({ id: req.id ?? null, ok: false, error: 'bad token' }) + '\n');
      } else if (req.cmd === 'observe') {
        sock.write(JSON.stringify({ id: req.id ?? null, ok: true, result: observation() }) + '\n');
      } else {
        sock.write(JSON.stringify({ id: req.id ?? null, ok: true, result: { ok: true, testMode: true } }) + '\n');
      }
    }
  });
  sock.on('close', () => console.log(`${new Date().toISOString()} disconnected ${remote}`));
  sock.on('error', err => console.log(`socket error ${remote}: ${err.message}`));
});
server.listen(port, bind, () => console.log(`test server listening ${bind}:${port}; Minecraft bot NOT started`));
