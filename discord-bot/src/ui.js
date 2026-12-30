'use strict';
// Discord message components as plain API objects (discord.js accepts
// these directly). Discord images cannot report click coordinates, so
// chunk picking is: map image + select menu + action buttons.
const { KNOWN_CHUNKS, CANDIDATES, STATUS_LABEL, knownChunk } = require('./chunks');

// Button styles: 1 primary, 2 secondary, 3 success, 4 danger
function button(customId, label, style = 2, disabled = false) {
  return { type: 2, custom_id: customId, label, style, disabled };
}
function row(...components) {
  return { type: 1, components };
}

function mainComponents() {
  return [
    row(
      button('mc:start', '▶ 起動', 3),
      button('mc:stop', '⏹ 退出', 4),
      button('mc:status', '状態', 1),
      button('mc:map', '🗺 地図', 1),
    ),
    row(
      button('mc:coords', '座標へ移動…', 2),
      button('mc:digcoords', 'チャンク指定で掘る…', 2),
      button('mc:digstop', '掘削停止', 4),
      button('mc:help', '使い方', 2),
    ),
    row(
      button('mc:view', '👁 視点共有（ボイス参加）', 1),
      button('mc:viewstop', '視点共有終了', 2),
    ),
  ];
}

function mapComponents(view = 'near') {
  return [
    row(chunkSelect()),
    row(
      button(view === 'wide' ? 'mc:map' : 'mc:mapwide',
        view === 'wide' ? '周辺地図' : '全体地図', 2),
      button('mc:status', '状態', 1),
      button('mc:coords', '座標へ移動…', 2),
      button('mc:digcoords', 'チャンク指定で掘る…', 2),
    ),
  ];
}

// Up to 25 options: nearby known chunks first, then candidates.
function chunkSelect() {
  const options = [];
  const seen = new Set();
  const add = (cx, cz, status, note) => {
    const key = `${cx},${cz}`;
    if (seen.has(key) || options.length >= 25) return;
    seen.add(key);
    options.push({
      label: `チャンク (${cx},${cz}) ${STATUS_LABEL[status] || status}`,
      value: key,
      description: (note || `x=${cx * 16}〜${cx * 16 + 15}, z=${cz * 16}〜${cz * 16 + 15}`).slice(0, 100),
    });
  };
  const near = KNOWN_CHUNKS
    .filter((c) => Math.abs(c.cx + 14) <= 5 && c.cz >= 15 && c.cz <= 19)
    .sort((a, b) => (Math.abs(a.cx + 14) + Math.abs(a.cz - 17))
      - (Math.abs(b.cx + 14) + Math.abs(b.cz - 17)));
  for (const c of near) add(c.cx, c.cz, c.status, c.note);
  for (const [cx, cz] of CANDIDATES) add(cx, cz, 'candidate', '次候補（周辺）');
  return {
    type: 3,
    custom_id: 'mc:selchunk',
    placeholder: 'チャンクを選ぶ（地図のマスと同じ座標）',
    options,
  };
}

function chunkActionComponents(cx, cz) {
  return [
    row(
      button(`mc:move:${cx},${cz}`, 'ここへ移動', 1),
      button(`mc:digscan:${cx},${cz}`, 'ここを掘る（走査）', 3),
      button('mc:map', '地図に戻る', 2),
    ),
  ];
}

function digConfirmComponents(pendingId, refuse) {
  return [
    row(
      button(`mc:diggo:${pendingId}`, 'この範囲で掘削開始', 3, !!refuse),
      button('mc:cancel', 'やめる', 2),
    ),
  ];
}

function restartComponents() {
  return [
    row(
      button('mc:restart', '再起動して入場し直す', 1),
      button('mc:stop', '退出（プロセス停止）', 4),
      button('mc:status', '状態', 2),
    ),
  ];
}

// Modal definitions (index.js converts to discord.js ModalBuilder).
const MODALS = {
  'mc:coords': {
    customId: 'mc:coordsmodal',
    title: '座標へ移動',
    fields: [
      { customId: 'x', label: 'X座標', placeholder: '例: -216', required: true },
      { customId: 'y', label: 'Y座標', placeholder: '例: 46', required: true },
      { customId: 'z', label: 'Z座標', placeholder: '例: 296', required: true },
    ],
  },
  'mc:digcoords': {
    customId: 'mc:digmodal',
    title: '掘るチャンクを指定',
    fields: [
      { customId: 'cx', label: 'チャンクX（例: -14）', placeholder: '-14', required: true },
      { customId: 'cz', label: 'チャンクZ（例: 18）', placeholder: '18', required: true },
    ],
  },
};

function chunkSummary(cx, cz) {
  const k = knownChunk(cx, cz);
  const status = k ? STATUS_LABEL[k.status] : (CANDIDATES.some(([x, z]) => x === cx && z === cz) ? '次候補' : '未記録');
  const lines = [
    `チャンク (${cx},${cz}) x=${cx * 16}〜${cx * 16 + 15}, z=${cz * 16}〜${cz * 16 + 15}［${status}］`,
  ];
  if (k && k.note) lines.push(k.note);
  return lines.join('\n');
}

module.exports = {
  button, row, mainComponents, mapComponents, chunkSelect,
  chunkActionComponents, digConfirmComponents, restartComponents,
  MODALS, chunkSummary,
};
