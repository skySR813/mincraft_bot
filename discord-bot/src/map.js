'use strict';
// Chunk map image for Discord. Discord images cannot report click
// coordinates, so this map is paired with a select menu + buttons:
// pick a chunk from the menu, then press move / dig.
const { Canvas } = require('./png');
const { KNOWN_CHUNKS, CANDIDATES, ANCHOR, chunkStatus } = require('./chunks');

const COLORS = {
  bg: [24, 28, 36],
  grid: [70, 80, 96],
  text: [235, 240, 245],
  dim: [150, 160, 175],
  done: [46, 140, 80],
  almost: [90, 170, 110],
  stopped: [200, 70, 60],
  postponed: [120, 110, 70],
  avoid: [150, 60, 90],
  candidate: [60, 110, 170],
  unknown: [44, 52, 64],
  bot: [255, 210, 60],
  selected: [255, 255, 255],
  anchor: [255, 160, 60],
};

const VIEWS = {
  near: { cxMin: -19, cxMax: -10, czMin: 14, czMax: 21, cell: 72 },
  wide: { cxMin: -26, cxMax: -10, czMin: 14, czMax: 21, cell: 52 },
};

// opts: {view, botPos:{x,y,z}|null, selected:{cx,cz}|null}
function drawMap(opts = {}) {
  const view = VIEWS[opts.view] || VIEWS.near;
  const cols = view.cxMax - view.cxMin + 1;
  const rows = view.czMax - view.czMin + 1;
  const cell = view.cell;
  const marginL = 44;
  const marginT = 40;
  const legendH = 64;
  const width = marginL + cols * cell + 12;
  const height = marginT + rows * cell + legendH;
  const c = new Canvas(width, height, COLORS.bg);

  c.text('CHUNK MAP (NORTH UP)', marginL, 10, COLORS.text, 2);
  c.text('N', width - 30, 8, COLORS.bot, 2);
  c.rect(width - 24, 26, 2, 12, COLORS.bot);
  c.rect(width - 27, 24, 8, 3, COLORS.bot);

  const known = new Map(KNOWN_CHUNKS.map((k) => [`${k.cx},${k.cz}`, k]));
  const cand = new Set(CANDIDATES.map(([x, z]) => `${x},${z}`));

  for (let cz = view.czMin; cz <= view.czMax; cz++) {
    // row label (cz)
    const ry = marginT + (cz - view.czMin) * cell;
    c.text(String(cz), 6, ry + cell / 2 - 7, COLORS.dim, 2);
    for (let cx = view.cxMin; cx <= view.cxMax; cx++) {
      const x = marginL + (cx - view.cxMin) * cell;
      const y = ry;
      const status = chunkStatus(cx, cz);
      c.rect(x + 1, y + 1, cell - 2, cell - 2, COLORS[status] || COLORS.unknown);
      c.frame(x, y, cell, cell, COLORS.grid, 1);
      // chunk coordinate label
      const label = `${cx}/${cz}`;
      const scale = cell >= 64 ? 2 : 1;
      const tw = c.textWidth(label, scale);
      c.text(label, x + Math.max(2, (cell - tw) / 2), y + 6, COLORS.text, scale);
      // block coordinate range (small)
      const range = `X${cx * 16} Z${cz * 16}`;
      const rw = c.textWidth(range, 1);
      if (rw < cell - 4) c.text(range, x + (cell - rw) / 2, y + cell - 16, COLORS.dim, 1);
      if (cx === ANCHOR.cx && cz === ANCHOR.cz) {
        c.frame(x + 3, y + 3, cell - 6, cell - 6, COLORS.anchor, 2);
      }
      if (opts.selected && opts.selected.cx === cx && opts.selected.cz === cz) {
        c.frame(x + 1, y + 1, cell - 2, cell - 2, COLORS.selected, 3);
      }
      void known; void cand;
    }
  }
  // column labels (cx) on top of grid
  for (let cx = view.cxMin; cx <= view.cxMax; cx++) {
    const x = marginL + (cx - view.cxMin) * cell;
    const label = String(cx);
    c.text(label, x + (cell - c.textWidth(label, 1)) / 2, marginT - 12, COLORS.dim, 1);
  }

  // bot marker
  if (opts.botPos && Number.isFinite(opts.botPos.x) && Number.isFinite(opts.botPos.z)) {
    const bx = marginL + ((opts.botPos.x - view.cxMin * 16) / 16) * cell;
    const bz = marginT + ((opts.botPos.z - view.czMin * 16) / 16) * cell;
    if (bx >= marginL && bx <= marginL + cols * cell && bz >= marginT && bz <= marginT + rows * cell) {
      c.circle(bx, bz, 9, [20, 20, 20]);
      c.circle(bx, bz, 7, COLORS.bot);
      c.text('BOT', bx + 12, bz - 7, COLORS.bot, 2);
    }
  }

  // legend
  const ly = marginT + rows * cell + 12;
  const items = [
    ['done', 'DONE'], ['almost', 'ALMOST'], ['stopped', 'STOPPED'],
    ['postponed', 'LATER'], ['avoid', 'AVOID'], ['candidate', 'NEXT'],
    ['unknown', 'UNKNOWN'],
  ];
  let lx = marginL;
  for (const [status, label] of items) {
    c.rect(lx, ly, 14, 14, COLORS[status]);
    c.frame(lx, ly, 14, 14, COLORS.grid, 1);
    lx += 18;
    lx += c.text(label, lx, ly + 3, COLORS.text, 1) + 14;
  }
  c.text('ORANGE FRAME = ANCHOR (PREVIOUS AREA)   YELLOW DOT = BOT', marginL, ly + 26, COLORS.dim, 1);

  return c.toPNG();
}

module.exports = { drawMap, VIEWS, COLORS };
