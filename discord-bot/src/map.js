'use strict';
// Terrain chunk map image for Discord.  Discord images cannot report
// click coordinates, so this map is paired with a select menu + buttons:
// pick a chunk from the menu, then press move / dig.
//
// When terrain cells are supplied (top block of each sampled column),
// every block is painted in a colour for its block type, shaded by the
// height difference to its north/west neighbours so slopes, pits and
// roofs are visible.  Digging status is drawn as a coloured frame around
// each chunk so it does not cover the terrain.  Columns with no sampled
// terrain are hatched and labelled as not-yet-fetched.
const { Canvas } = require('./png');
const { KNOWN_CHUNKS, CANDIDATES, ANCHOR, chunkStatus } = require('./chunks');
const { isBuilding, PROT } = require('./scan');

const COLORS = {
  bg: [24, 28, 36],
  grid: [70, 80, 96],
  text: [235, 240, 245],
  dim: [150, 160, 175],
  done: [46, 140, 80],
  almost: [90, 170, 110],
  stopped: [220, 70, 60],
  postponed: [190, 160, 70],
  avoid: [210, 80, 130],
  candidate: [80, 150, 230],
  unknown: [44, 52, 64],
  bot: [255, 210, 60],
  selected: [255, 255, 255],
  anchor: [255, 160, 60],
  noData: [38, 44, 56],
  noDataHatch: [72, 84, 104],
  labelBg: [16, 20, 28],
};

const VIEWS = {
  near: { cxMin: -19, cxMax: -10, czMin: 14, czMax: 21, cell: 72 },
  wide: { cxMin: -26, cxMax: -10, czMin: 14, czMax: 21, cell: 52 },
};

// Block-type colours (top-down, roughly Minecraft map colours).
const BLOCK_COLORS = {
  grass: [96, 172, 72],
  dirt: [134, 96, 67],
  stone: [128, 128, 132],
  deepslate: [72, 72, 82],
  sand: [220, 207, 163],
  gravel: [132, 126, 124],
  water: [52, 95, 218],
  lava: [240, 110, 24],
  leaves: [56, 128, 44],
  log: [104, 82, 50],
  wood: [168, 136, 88],
  snow: [240, 248, 248],
  ice: [160, 200, 240],
  clay: [160, 166, 178],
  mud: [92, 74, 62],
  bedrock: [52, 52, 58],
  ore: [150, 130, 110],
  building: [196, 120, 84],
  protected: [255, 64, 200],
  plant: [120, 190, 90],
  other: [150, 150, 150],
};

function blockCategory(name) {
  const n = String(name || '');
  if (PROT.has(n)) return 'protected';
  if (n === 'water' || n === 'bubble_column' || n === 'kelp' || n === 'seagrass' || n === 'tall_seagrass') return 'water';
  if (n === 'lava') return 'lava';
  if (n === 'bedrock') return 'bedrock';
  if (n.endsWith('_leaves')) return 'leaves';
  if (n.endsWith('_log') || n.endsWith('_wood') || n.endsWith('_stem') || n.endsWith('_hyphae')) return 'log';
  if (n === 'grass_block' || n === 'moss_block' || n === 'moss_carpet') return 'grass';
  if (['dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'dirt_path', 'farmland'].includes(n)) return 'dirt';
  if (n === 'mud' || n === 'muddy_mangrove_roots') return 'mud';
  if (n.includes('sand') && !n.includes('sandstone')) return 'sand';
  if (n === 'gravel' || n === 'suspicious_gravel') return 'gravel';
  if (n === 'snow' || n === 'snow_block' || n === 'powder_snow') return 'snow';
  if (n.includes('ice')) return 'ice';
  if (n === 'clay') return 'clay';
  if (n.includes('deepslate') || n === 'tuff' || n === 'calcite') return 'deepslate';
  if (n.endsWith('_ore') || n === 'ancient_debris' || n.includes('raw_')) return 'ore';
  if (['short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'sugar_cane',
    'bamboo', 'lily_pad', 'vine', 'glow_lichen'].includes(n)
    || n.includes('flower') || n.includes('sapling') || n.includes('mushroom')
    || n.includes('coral') || n.includes('roots') || n.includes('sprouts')) return 'plant';
  if (isBuilding(n) || n.includes('planks') || n.includes('brick') || n.includes('concrete')
    || n.includes('terracotta') || n.includes('wool') || n.includes('glass')) return 'building';
  if (n.includes('stone') || n.includes('andesite') || n.includes('diorite')
    || n.includes('granite') || n.includes('obsidian') || n.includes('basalt')
    || n.includes('blackstone') || n.includes('sandstone') || n.includes('quartz')
    || n.includes('prismarine') || n.includes('copper') || n.includes('iron')
    || n.includes('gold') || n.includes('diamond') || n.includes('emerald')
    || n.includes('netherite') || n.includes('amethyst')) return 'stone';
  if (n.includes('nether') || n.includes('crimson') || n.includes('warped')
    || n === 'soul_sand' || n === 'soul_soil' || n === 'magma_block' || n === 'glowstone') return 'building';
  if (n.includes('end_stone') || n.includes('purpur')) return 'sand';
  return 'other';
}

function blockColor(name) {
  return BLOCK_COLORS[blockCategory(name)] || BLOCK_COLORS.other;
}

// Height shading: brighter when this column stands above its north/west
// neighbours, darker when it sits below them (pit walls, cliff shadows).
function shadeColor(color, y, northY, westY) {
  let slope = 0;
  if (Number.isFinite(northY)) slope += Math.max(-6, Math.min(6, y - northY));
  if (Number.isFinite(westY)) slope += Math.max(-6, Math.min(6, y - westY));
  const factor = Math.max(0.55, Math.min(1.3, 1 + slope * 0.055));
  return color.map((v) => Math.max(0, Math.min(255, Math.round(v * factor))));
}

function blend(base, over, alpha) {
  return base.map((v, i) => Math.round(v * (1 - alpha) + over[i] * alpha));
}

const TERRAIN_LEGEND = [
  ['grass', 'GRASS'], ['dirt', 'DIRT'], ['stone', 'STONE'],
  ['deepslate', 'DEEP'], ['sand', 'SAND'], ['water', 'WATER'],
  ['lava', 'LAVA'], ['leaves', 'LEAVES'], ['log', 'LOG'],
  ['building', 'BUILD'], ['protected', 'CHEST/SPAWN'], ['bedrock', 'BEDROCK'],
];

// opts: {view, botPos, selected, terrain: Map<"x,z",{x,y,z,name}>|null,
//        terrainMeta:{fetchedAt,cached,partial,coverage}|null}
function drawMapCanvas(opts = {}) {
  const base = VIEWS[opts.view] || VIEWS.near;
  const cols = base.cxMax - base.cxMin + 1;
  const rows = base.czMax - base.czMin + 1;
  // If the bot / selected chunk is outside the recorded work area
  // (e.g. a local test world), re-centre the same-size view on it so
  // the fetched terrain is actually visible instead of 0% coverage.
  let view = base;
  const focus = opts.selected
    || (opts.botPos ? { cx: Math.floor(opts.botPos.x / 16), cz: Math.floor(opts.botPos.z / 16) } : null);
  if (focus && (focus.cx < base.cxMin || focus.cx > base.cxMax
      || focus.cz < base.czMin || focus.cz > base.czMax)) {
    const cxMin = focus.cx - Math.floor(cols / 2);
    const czMin = focus.cz - Math.floor(rows / 2);
    view = { ...base, cxMin, cxMax: cxMin + cols - 1, czMin, czMax: czMin + rows - 1 };
  }
  const cell = view.cell;
  const marginL = 44;
  const marginT = 56;
  const legendH = 118;
  const width = marginL + cols * cell + 12;
  const height = marginT + rows * cell + legendH;
  const c = new Canvas(width, height, COLORS.bg);
  const terrain = opts.terrain && opts.terrain.size ? opts.terrain : null;
  const meta = opts.terrainMeta || null;

  c.text('TERRAIN CHUNK MAP (NORTH UP)', marginL, 8, COLORS.text, 2);
  const sub = terrain
    ? `TERRAIN ${meta && meta.cached ? 'CACHE' : 'LIVE'} ${meta && meta.fetchedAt ? String(meta.fetchedAt).slice(0, 16).replace('T', ' ') + ' UTC' : ''}${meta && meta.partial ? ' PARTIAL' : ''}`
    : 'NO TERRAIN DATA (BOT NOT IN WORLD)';
  c.text(sub, marginL, 26, terrain ? COLORS.dim : COLORS.stopped, 1);
  c.text('N', width - 30, 8, COLORS.bot, 2);
  c.rect(width - 24, 26, 2, 12, COLORS.bot);
  c.rect(width - 27, 24, 8, 3, COLORS.bot);

  const blockPx = cell / 16;
  let terrainBlocks = 0;
  let viewBlocks = 0;

  for (let cz = view.czMin; cz <= view.czMax; cz++) {
    const ry = marginT + (cz - view.czMin) * cell;
    c.text(String(cz), 6, ry + cell / 2 - 7, COLORS.dim, 2);
    for (let cx = view.cxMin; cx <= view.cxMax; cx++) {
      const x = marginL + (cx - view.cxMin) * cell;
      const y = ry;
      const status = chunkStatus(cx, cz);
      // Base: dark status tint (visible where terrain is unknown).
      c.rect(x, y, cell, cell, blend(COLORS.noData, COLORS[status] || COLORS.unknown, 0.25));

      if (terrain) {
        for (let bz = 0; bz < 16; bz++) {
          for (let bx = 0; bx < 16; bx++) {
            const wx = cx * 16 + bx;
            const wz = cz * 16 + bz;
            viewBlocks++;
            const t = terrain.get(`${wx},${wz}`);
            const px0 = Math.floor(x + bx * blockPx);
            const px1 = Math.max(px0 + 1, Math.floor(x + (bx + 1) * blockPx));
            const py0 = Math.floor(y + bz * blockPx);
            const py1 = Math.max(py0 + 1, Math.floor(y + (bz + 1) * blockPx));
            if (!t) {
              // Not fetched: hatch so it cannot be mistaken for terrain.
              if ((bx + bz) % 4 === 0) c.rect(px0, py0, px1 - px0, py1 - py0, COLORS.noDataHatch);
              continue;
            }
            terrainBlocks++;
            const north = terrain.get(`${wx},${wz - 1}`);
            const west = terrain.get(`${wx - 1},${wz}`);
            const color = shadeColor(
              blockColor(t.name), t.y,
              north ? north.y : null, west ? west.y : null,
            );
            c.rect(px0, py0, px1 - px0, py1 - py0, color);
            if (blockCategory(t.name) === 'protected') {
              c.frame(px0, py0, px1 - px0, py1 - py0, [255, 255, 255], 1);
            }
          }
        }
      } else {
        viewBlocks += 256;
        for (let i = -cell; i < cell; i += 10) {
          for (let j = 0; j < cell; j++) {
            const hx = x + i + j;
            if (hx >= x && hx < x + cell) c.set(hx, y + j, COLORS.noDataHatch);
          }
        }
      }

      // Chunk boundary + digging-status frame (does not cover terrain).
      c.frame(x, y, cell, cell, COLORS.grid, 1);
      if (status !== 'unknown') c.frame(x + 2, y + 2, cell - 4, cell - 4, COLORS[status], 3);
      if (cx === ANCHOR.cx && cz === ANCHOR.cz) {
        c.frame(x + 6, y + 6, cell - 12, cell - 12, COLORS.anchor, 2);
      }
      if (opts.selected && opts.selected.cx === cx && opts.selected.cz === cz) {
        c.frame(x + 1, y + 1, cell - 2, cell - 2, COLORS.selected, 2);
      }
      // Coordinate label on a dark plate so it stays readable over terrain.
      const label = `${cx}/${cz}`;
      const scale = 1;
      const tw = c.textWidth(label, scale);
      const lx = x + 5;
      c.rect(lx - 2, y + 4, tw + 4, 11, COLORS.labelBg);
      c.text(label, lx, y + 6, COLORS.text, scale);
      const range = `X${cx * 16} Z${cz * 16}`;
      const rw = c.textWidth(range, 1);
      if (rw < cell - 8) {
        const rx = x + cell - rw - 5;
        c.rect(rx - 2, y + cell - 15, rw + 4, 11, COLORS.labelBg);
        c.text(range, rx, y + cell - 13, COLORS.dim, 1);
      }
    }
  }
  for (let cx = view.cxMin; cx <= view.cxMax; cx++) {
    const x = marginL + (cx - view.cxMin) * cell;
    const label = String(cx);
    c.text(label, x + (cell - c.textWidth(label, 1)) / 2, marginT - 12, COLORS.dim, 1);
  }

  if (opts.botPos && Number.isFinite(opts.botPos.x) && Number.isFinite(opts.botPos.z)) {
    const bx = marginL + ((opts.botPos.x - view.cxMin * 16) / 16) * cell;
    const bz = marginT + ((opts.botPos.z - view.czMin * 16) / 16) * cell;
    if (bx >= marginL && bx <= marginL + cols * cell && bz >= marginT && bz <= marginT + rows * cell) {
      c.circle(bx, bz, 10, [20, 20, 20]);
      c.circle(bx, bz, 8, COLORS.bot);
      c.circle(bx, bz, 3, [20, 20, 20]);
      const labelX = Math.min(bx + 13, width - 44);
      c.rect(labelX - 2, bz - 9, 38, 16, COLORS.labelBg);
      c.text('BOT', labelX, bz - 7, COLORS.bot, 2);
    }
  }

  // Legends: terrain colours, then digging-status frames.
  let ly = marginT + rows * cell + 10;
  c.text('BLOCKS:', marginL, ly + 3, COLORS.dim, 1);
  let lx = marginL + 52;
  for (const [cat, label] of TERRAIN_LEGEND) {
    const itemW = 18 + c.textWidth(label, 1) + 12;
    if (lx + itemW > width - 8) { lx = marginL + 52; ly += 20; }
    c.rect(lx, ly, 14, 14, BLOCK_COLORS[cat]);
    c.frame(lx, ly, 14, 14, COLORS.grid, 1);
    lx += 18;
    lx += c.text(label, lx, ly + 3, COLORS.text, 1) + 12;
  }
  ly += 24;
  c.text('FRAME:', marginL, ly + 3, COLORS.dim, 1);
  lx = marginL + 52;
  const statusItems = [
    ['done', 'DONE'], ['almost', 'ALMOST'], ['stopped', 'STOPPED'],
    ['postponed', 'LATER'], ['avoid', 'AVOID'], ['candidate', 'NEXT'],
  ];
  for (const [status, label] of statusItems) {
    const itemW = 18 + c.textWidth(label, 1) + 12;
    if (lx + itemW > width - 8) { lx = marginL + 52; ly += 20; }
    c.rect(lx, ly, 14, 14, COLORS.noData);
    c.frame(lx, ly, 14, 14, COLORS[status], 3);
    lx += 18;
    lx += c.text(label, lx, ly + 3, COLORS.text, 1) + 12;
  }
  ly += 24;
  const coverage = viewBlocks ? Math.round(terrainBlocks / viewBlocks * 100) : 0;
  c.text(
    terrain
      ? `HATCH = NOT FETCHED   TERRAIN COVERAGE ${coverage}% OF VIEW   ORANGE = ANCHOR`
      : 'HATCH = NO TERRAIN DATA   ORANGE FRAME = ANCHOR   YELLOW DOT = BOT',
    marginL, ly, COLORS.dim, 1,
  );

  c.terrainCoverage = viewBlocks ? terrainBlocks / viewBlocks : 0;
  return c;
}

function drawMap(opts = {}) {
  return drawMapCanvas(opts).toPNG();
}

module.exports = {
  drawMap, drawMapCanvas, VIEWS, COLORS, BLOCK_COLORS,
  blockCategory, blockColor, shadeColor,
  _known: KNOWN_CHUNKS, _candidates: CANDIDATES,
};
