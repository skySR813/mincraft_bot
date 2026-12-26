'use strict';
// Known open-pit chunks around the previous work area, recorded in the
// chunk-digging tracker (2026-12-25). Used for the Discord map and the
// chunk select menu. status: done | almost | stopped | postponed | avoid
const KNOWN_CHUNKS = [
  { cx: -12, cz: 16, status: 'done', note: '最初の露天掘り。y=-62〜-64まで完了' },
  { cx: -13, cz: 16, status: 'almost', note: '最下層1001/1024、残りは到達不能セル' },
  { cx: -14, cz: 16, status: 'postponed', note: '掘削層へ戻れず停滞。保護セルあり（そのセルだけ残す）' },
  { cx: -15, cz: 16, status: 'postponed', note: '上面y=66が高く開始できなかった' },
  { cx: -12, cz: 17, status: 'avoid', note: 'トライアルチャンバーの構造物があるため避ける' },
  { cx: -13, cz: 17, status: 'done', note: '岩盤まで掘削済み' },
  { cx: -14, cz: 17, status: 'done', note: '最終層y=-59まで完了' },
  { cx: -15, cz: 17, status: 'postponed', note: '上面が高く後回し（y=62〜73）' },
  { cx: -16, cz: 17, status: 'postponed', note: '上面が高く後回し。トライアルスポナーあり' },
  { cx: -17, cz: 17, status: 'postponed', note: '上面が高く後回し。トライアルスポナーあり' },
  { cx: -18, cz: 17, status: 'postponed', note: '上面が高く後回し（y=62〜73）' },
  { cx: -19, cz: 17, status: 'postponed', note: '上面が高く後回し（y=62〜73）' },
  { cx: -20, cz: 17, status: 'postponed', note: '上面が高く後回し（y=62〜73）' },
  { cx: -21, cz: 17, status: 'postponed', note: '上面が高く後回し（y=62〜73）' },
  { cx: -22, cz: 17, status: 'postponed', note: '上面が高く後回し（y=62〜73）' },
  { cx: -23, cz: 17, status: 'postponed', note: '上面が高く後回し（y=62〜73）' },
  { cx: -24, cz: 17, status: 'postponed', note: '前回位置から遠いため対象外に戻した' },
  { cx: -13, cz: 18, status: 'avoid', note: 'トライアルチャンバーの構造物があるため避ける' },
  { cx: -14, cz: 18, status: 'stopped', note: '掘削下限を越えて岩盤窪みに閉じ込められ切断。再開判断待ち' },
];

// Nearby next candidates (already-dug-down area first), from the
// nearby-limited guard candidate list.
const CANDIDATES = [
  [-15, 18], [-14, 19], [-15, 19], [-16, 18], [-16, 19],
  [-14, 20], [-15, 20], [-16, 20], [-13, 19], [-13, 20],
  [-17, 18], [-17, 19], [-17, 20],
];

// Anchor = previous work area. Digging far from here needs a warning.
const ANCHOR = { cx: -14, cz: 17 };

const STATUS_LABEL = {
  done: '完了',
  almost: 'ほぼ完了',
  stopped: '停止中',
  postponed: '後回し',
  avoid: '避ける',
  candidate: '次候補',
  unknown: '未記録',
};

function chunkKey(cx, cz) { return `${cx},${cz}`; }

function knownChunk(cx, cz) {
  return KNOWN_CHUNKS.find((c) => c.cx === cx && c.cz === cz) || null;
}

function chunkStatus(cx, cz) {
  const k = knownChunk(cx, cz);
  if (k) return k.status;
  if (CANDIDATES.some(([x, z]) => x === cx && z === cz)) return 'candidate';
  return 'unknown';
}

function anchorDistance(cx, cz) {
  return Math.max(Math.abs(cx - ANCHOR.cx), Math.abs(cz - ANCHOR.cz));
}

module.exports = {
  KNOWN_CHUNKS, CANDIDATES, ANCHOR, STATUS_LABEL,
  chunkKey, knownChunk, chunkStatus, anchorDistance,
};
