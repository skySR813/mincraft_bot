'use strict';
// Mock Minecraft agent control server for tests. Fake world:
// flat ground top y=45, bedrock top y=-60, one trial spawner,
// a few building blocks, leaves above ground.
const net = require('net');

function fakeBlock(x, y, z) {
  if (x === -216 && y === -6 && z === 263) return 'trial_spawner';
  if (x === -211 && y === -5 && z === 260) return 'vault';
  if (y === 46 && x % 5 === 0) return 'oak_leaves';
  if (y === 45) return 'grass_block';
  if (y > 45) return 'air';
  if (y === 44 && x === -220 && z === 290) return 'oak_planks';
  if (y <= -60) return y === -60 && (x + z) % 3 === 0 ? 'bedrock' : (y < -60 ? 'bedrock' : 'deepslate');
  return 'stone';
}

function startMockAgent(opts = {}) {
  const calls = [];
  const state = {
    spawned: opts.spawned !== false,
    position: { x: -216.5, y: 46, z: 280.5 },
    digRunning: false,
  };
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sock.write(JSON.stringify({ type: 'hello' }) + '\n');
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        calls.push(req);
        const reply = (result) => sock.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
        const fail = (error) => sock.write(JSON.stringify({ id: req.id, ok: false, error }) + '\n');
        switch (req.cmd) {
          case 'observe':
            if (!state.spawned) fail("Cannot read properties of undefined (reading 'getBlock')");
            else reply({
              position: state.position, health: 20, food: 18,
              dimension: 'minecraft:overworld', timeOfDay: 6000,
              inventory: [{ name: 'netherite_pickaxe', count: 1 }, { name: 'golden_carrot', count: 64 }],
            });
            break;
          case 'block':
            reply({ x: req.x, y: req.y, z: req.z, name: state.spawned ? fakeBlock(req.x, req.y, req.z) : null });
            break;
          case 'goto':
            state.position = { x: req.x, y: req.y, z: req.z };
            reply({ ok: true });
            break;
          case 'say': reply({ ok: true }); break;
          case 'stop': reply({ ok: true }); break;
          case 'quit': reply({ ok: true }); state.spawned = false; break;
          case 'setMemory': reply({ ok: true }); break;
          case 'skillStatus':
            reply({ skills: state.digRunning ? [{ id: 7, name: 'chunk_dig', status: 'running' }] : [] });
            break;
          case 'cancelSkill': state.digRunning = false; reply({ ok: true }); break;
          case 'runSkill': state.digRunning = true; reply({ ok: true }); break;
          default: fail('unknown cmd: ' + req.cmd);
        }
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, calls, state, port: server.address().port });
    });
  });
}

module.exports = { startMockAgent, fakeBlock };
