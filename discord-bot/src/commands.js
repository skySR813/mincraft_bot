'use strict';
// Safe command set only. No server commands, digging arbitrary blocks,
// dropping items, or permission changes.
const fs = require('fs');
const path = require('path');
const { agentRequest } = require('./agent-client');

const GOTO_BOUNDS = { xMin: -4000, xMax: 4000, yMin: -64, yMax: 320, zMin: -4000, zMax: 4000 };
const HELP = [
  '!mc status — 状態確認',
  '!mc dig start — チャンク掘削を再開',
  '!mc dig stop — 掘削を停止',
  '!mc goto x y z — 座標へ移動',
  '!mc chat <文章> — ゲーム内チャット送信',
].join('\n');

function digState() {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../linux-agent/chunk_dig_state.json'), 'utf8'));
  } catch (_) { return null; }
}

async function handleCommand(text) {
  const parts = text.trim().split(/\s+/);
  const sub = (parts[1] || 'help').toLowerCase();

  if (sub === 'help') return HELP;

  if (sub === 'status') {
    const s = await agentRequest('observe');
    const inv = {};
    for (const i of s.inventory || []) inv[i.name] = (inv[i.name] || 0) + i.count;
    const top = Object.entries(inv).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([n, c]) => `${n}×${c}`).join(', ') || 'なし';
    const p = s.position || {};
    const st = digState();
    const dig = st ? `掘削 chunk(${st.chunkX},${st.chunkZ}) y=${st.yTop}〜${st.yBottom} ${st.nextIndex}/1024` : '掘削状態なし';
    return `座標 (${Number(p.x).toFixed(1)}, ${Number(p.y).toFixed(1)}, ${Number(p.z).toFixed(1)}) HP ${s.health}/20 空腹 ${s.food}/20 時刻 ${s.timeOfDay}\n${dig}\n持ち物: ${top}`;
  }

  if (sub === 'dig' && parts[2] === 'start') {
    const st = digState();
    if (!st) return '掘削状態がありません。先にゲーム側で掘削を開始してください。';
    const r = await agentRequest('runSkill', {
      skill: 'chunk_dig',
      params: {
        chunkX: st.chunkX, chunkZ: st.chunkZ, bounds: st.bounds || null,
        yTop: st.yTop, yBottom: st.yBottom, maxBlocks: 10000,
        chest: [{ x: -200, y: 68, z: 258 }, { x: -192, y: 68, z: 259 }, { x: -192, y: 68, z: 257 }],
        reset: false, force: true, timeoutMs: 900000,
      },
    });
    return r && r.ok === false ? `開始できませんでした: ${r.error || ''}` : `掘削を再開しました（chunk ${st.chunkX},${st.chunkZ} y=${st.yTop}〜${st.yBottom}、${st.nextIndex}/1024から）`;
  }

  if (sub === 'dig' && parts[2] === 'stop') {
    const tasks = await agentRequest('listTasks');
    const running = (tasks.execution && tasks.execution.runningSkills) || [];
    const dig = running.find((x) => x.name === 'chunk_dig');
    if (!dig) return '掘削は実行中ではありません。';
    await agentRequest('cancelSkill', { skillId: dig.id });
    return '掘削を停止しました。進捗は保存されています。';
  }

  if (sub === 'goto') {
    const [x, y, z] = parts.slice(2, 5).map(Number);
    if (![x, y, z].every(Number.isFinite)) return '使い方: !mc goto x y z';
    if (x < GOTO_BOUNDS.xMin || x > GOTO_BOUNDS.xMax || y < GOTO_BOUNDS.yMin || y > GOTO_BOUNDS.yMax || z < GOTO_BOUNDS.zMin || z > GOTO_BOUNDS.zMax) {
      return '座標が許可範囲外です。';
    }
    await agentRequest('goto', { x, y, z, range: 1, timeoutMs: 60000 }, 70000);
    const s = await agentRequest('observe');
    const p = s.position || {};
    return `移動結果: 現在 (${Number(p.x).toFixed(1)}, ${Number(p.y).toFixed(1)}, ${Number(p.z).toFixed(1)})`;
  }

  if (sub === 'chat') {
    const msg = text.trim().replace(/^!mc\s+chat\s+/i, '').slice(0, 200);
    if (!msg || msg.startsWith('/')) return '送信できません（空、またはサーバーコマンドは禁止）。';
    await agentRequest('say', { text: msg });
    return 'ゲーム内チャットへ送信しました。';
  }

  return '不明な命令です。\n' + HELP;
}

module.exports = { handleCommand, HELP };
