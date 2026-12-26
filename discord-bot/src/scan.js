'use strict';
// Pre-dig chunk scan through the agent 'block' command (pipelined).
// Same rules as the external guard: protected cells (spawner / vault /
// chest ...) are kept as single cells, digging floor is one above the
// highest bedrock and never below y=-59, houses/buildings are avoided.
const { agentBatch } = require('./agent-client');
const { anchorDistance, chunkStatus } = require('./chunks');

const PROT = new Set(['spawner', 'trial_spawner', 'vault', 'chest', 'trapped_chest', 'ender_chest', 'barrel']);
const BUILD_SUB = ['planks', 'door', 'bed', 'crafting_table', 'furnace', 'fence', 'torch', 'lantern', 'glass', 'brick', 'stairs', 'slab', 'wool', 'carpet', 'sign', 'anvil', 'enchanting', 'bookshelf', 'shulker', 'hopper', 'dispenser', 'dropper', 'piston', 'observer', 'rail', 'ladder', 'scaffolding', 'concrete', 'terracotta', 'glazed', 'waxed', 'cut_copper', 'copper_block', 'copper_bulb', 'copper_grate', 'copper_door', 'copper_trapdoor', 'tuff_bricks', 'polished', 'chiseled', 'smooth_stone', 'stone_bricks', 'iron_bars', 'chain', 'beacon', 'lectern', 'loom', 'smithing', 'stonecutter', 'grindstone', 'composter', 'cauldron', 'bell', 'campfire', 'flower_pot', 'banner', 'candle'];
const AIR = new Set(['air', 'cave_air', 'void_air']);

function isBuilding(name) {
  if (!name || name === 'bedrock' || name.endsWith('redstone_ore')) return false;
  return BUILD_SUB.some((s) => name.includes(s));
}

function isVegetation(name) {
  return !!name && (name.includes('leaves') || name.endsWith('_log') || name.endsWith('_wood')
    || name === 'short_grass' || name === 'tall_grass' || name.includes('flower') || name.includes('sapling')
    || name.includes('vine') || name.includes('mushroom')
    || ['fern', 'large_fern', 'dead_bush', 'sugar_cane', 'bamboo', 'kelp', 'seagrass', 'tall_seagrass', 'lily_pad', 'snow'].includes(name));
}

const SCAN_Y_TOP = 80;
const SCAN_Y_BOTTOM = -64;
const DIG_FLOOR_MIN = -59; // never dig below this, even if bedrock is lower
const BUILDING_REFUSE = 200;
const HIGH_TOP = 60;

// deps.batch(requests) -> [{ok,result|error}] (injectable for tests)
async function scanChunk(cx, cz, deps = {}) {
  const batch = deps.batch || ((reqs) => agentBatch(reqs, { timeoutMs: 180000 }));
  const positions = [];
  for (let x = cx * 16; x < cx * 16 + 16; x++) {
    for (let z = cz * 16; z < cz * 16 + 16; z++) {
      for (let y = SCAN_Y_TOP; y >= SCAN_Y_BOTTOM; y--) positions.push([x, y, z]);
    }
  }
  const names = new Array(positions.length).fill(null);
  const BATCH = 4000;
  for (let i = 0; i < positions.length; i += BATCH) {
    const slice = positions.slice(i, i + BATCH);
    const res = await batch(slice.map(([x, y, z]) => ({ cmd: 'block', x, y, z })));
    res.forEach((r, j) => {
      names[i + j] = r && r.ok && r.result ? (r.result.name || null) : null;
    });
    if (deps.onProgress) deps.onProgress(Math.min(i + BATCH, positions.length), positions.length);
  }

  let nulls = 0;
  let building = 0;
  const buildingExamples = [];
  const protectedCells = [];
  let bedrockTop = SCAN_Y_BOTTOM;
  const groundTops = [];
  const tops = [];
  let idx = 0;
  for (let x = cx * 16; x < cx * 16 + 16; x++) {
    for (let z = cz * 16; z < cz * 16 + 16; z++) {
      let top = null;
      let groundTop = null;
      for (let y = SCAN_Y_TOP; y >= SCAN_Y_BOTTOM; y--, idx++) {
        const n = names[idx];
        if (n === null) { nulls++; continue; }
        if (top === null && !AIR.has(n)) top = y;
        if (groundTop === null && !AIR.has(n) && n !== 'water' && !isVegetation(n)) groundTop = y;
        if (PROT.has(n)) protectedCells.push([x, y, z, n]);
        if (isBuilding(n)) {
          building++;
          if (buildingExamples.length < 8) buildingExamples.push([x, y, z, n]);
        }
        if (n === 'bedrock' && y > bedrockTop) bedrockTop = y;
      }
      if (top !== null) tops.push(top);
      if (groundTop !== null) groundTops.push(groundTop);
    }
  }

  const nullRatio = nulls / positions.length;
  const unscannable = tops.length === 0 || nullRatio > 0.5;
  const groundTop = groundTops.length ? Math.max(...groundTops) : null;
  const topMax = tops.length ? Math.max(...tops) : null;
  const floor = Math.max(DIG_FLOOR_MIN, bedrockTop + 1);

  const warnings = [];
  let verdict = 'ok';
  if (unscannable) {
    verdict = 'refuse';
    warnings.push('走査できません（チャンク未読み込み。Botが近くにいる必要があります）');
  }
  if (building > BUILDING_REFUSE) {
    verdict = 'refuse';
    warnings.push(`建築物・構造物ブロックが${building}個あります。家や構造物を壊さないため掘りません`);
  } else if (building > 0) {
    warnings.push(`建築物らしいブロックが${building}個あります（例: ${buildingExamples.map((e) => `${e[3]}(${e[0]},${e[1]},${e[2]})`).join(', ')}）`);
    if (verdict === 'ok') verdict = 'warn';
  }
  if (groundTop !== null && groundTop > HIGH_TOP) {
    warnings.push(`地面の上面 y=${groundTop} が高く、掘削層へ戻れなくなる恐れがあります（後回し推奨）`);
    if (verdict === 'ok') verdict = 'warn';
  }
  if (groundTop !== null && groundTop <= floor) {
    warnings.push(`すでに掘削下限 y=${floor} 付近まで掘られています`);
    if (verdict === 'ok') verdict = 'warn';
  }
  if (protectedCells.length) {
    warnings.push(`保護セル${protectedCells.length}個（スポナー・宝物庫・チェスト等）はそのセルだけ残します`);
  }
  const dist = anchorDistance(cx, cz);
  if (dist > 6) {
    warnings.push(`前回位置の周辺から${dist}チャンク離れています`);
    if (verdict === 'ok') verdict = 'warn';
  }
  const status = chunkStatus(cx, cz);
  if (status === 'avoid') {
    warnings.push('このチャンクは構造物のため「避ける」と記録されています');
    if (verdict === 'ok') verdict = 'warn';
  }
  if (status === 'done' || status === 'almost') {
    warnings.push(`このチャンクは「${status === 'done' ? '完了' : 'ほぼ完了'}」と記録されています`);
    if (verdict === 'ok') verdict = 'warn';
  }
  if (status === 'postponed' || status === 'stopped') {
    warnings.push(`このチャンクは「${status === 'postponed' ? '後回し' : '停止中'}」と記録されています`);
    if (verdict === 'ok') verdict = 'warn';
  }

  return {
    cx, cz, groundTop, topMax, building, buildingExamples,
    protectedCells, bedrockTop, floor, nullRatio, unscannable,
    verdict, warnings, status, anchorDistance: dist,
    scannedAt: new Date().toISOString(),
  };
}

function formatScan(scan) {
  const lines = [
    `チャンク (${scan.cx},${scan.cz}) x=${scan.cx * 16}〜${scan.cx * 16 + 15}, z=${scan.cz * 16}〜${scan.cz * 16 + 15}（16×16全幅）`,
    `地面の上面 y=${scan.groundTop}（樹冠含む最高 y=${scan.topMax}）/ 掘削下限 y=${scan.floor}（岩盤最上位 y=${scan.bedrockTop}）`,
    `建築物ブロック ${scan.building}個 / 保護セル ${scan.protectedCells.length}個`,
  ];
  if (scan.protectedCells.length) {
    lines.push('保護: ' + scan.protectedCells.slice(0, 10)
      .map(([x, y, z, n]) => `${n}(${x},${y},${z})`).join(', ')
      + (scan.protectedCells.length > 10 ? ' …' : ''));
  }
  for (const w of scan.warnings) lines.push('⚠ ' + w);
  return lines.join('\n');
}

module.exports = {
  scanChunk, formatScan, isBuilding, isVegetation,
  PROT, DIG_FLOOR_MIN, BUILDING_REFUSE, HIGH_TOP,
};
