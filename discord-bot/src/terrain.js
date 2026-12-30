'use strict';
// Top-surface terrain sampling for the Discord map.
//
// The Minecraft agent exposes a read-only `block` command.  Querying every
// Y level of every column in the whole chunk-map view would be millions of
// requests, so the map samples a practical 5x5-chunk area around the bot /
// selected chunk and merges the result into a persistent cache.  Columns
// outside the sampled area (or in unloaded chunks) stay explicitly
// "unknown" in the renderer instead of being painted as terrain.
//
// Sampling is neighbour-guided: each column starts a few blocks above the
// previous row's surface and walks down to the first non-air block.  If the
// first probe is already inside terrain (a roof / cliff taller than the
// neighbour), it walks up until it reaches air, so the reported block is
// the top of that column.  This needs roughly 5-15 block queries per
// column on ordinary terrain instead of ~145 for a full vertical scan.
const fs = require('fs');
const path = require('path');
const { agentBatch } = require('./agent-client');

const AIR = new Set(['air', 'cave_air', 'void_air']);
const DEFAULT_CACHE_FILE = path.resolve(__dirname, '..', 'terrain-cache.json');
const MAX_CACHE_CELLS = 120000;

function cellKey(x, z) { return `${x},${z}`; }

// deps.batch(requests) -> [{ok,result|error}] (injectable for tests)
// opts: {centerCx, centerCz, chunkRadius=2, timeoutMs, onProgress,
//        startY=84, batchSize=4000, now}
async function fetchTerrain(opts = {}, deps = {}) {
  const batch = deps.batch || ((reqs) => agentBatch(reqs, { timeoutMs: 60000 }));
  const centerCx = Math.trunc(opts.centerCx ?? -14);
  const centerCz = Math.trunc(opts.centerCz ?? 17);
  const chunkRadius = Math.max(0, Math.min(3, Math.trunc(opts.chunkRadius ?? 2)));
  const timeoutMs = opts.timeoutMs ?? 45000;
  const batchSize = Math.max(100, opts.batchSize || 4000);
  const startY = opts.startY ?? 84;
  const deadline = Date.now() + timeoutMs;

  const x0 = (centerCx - chunkRadius) * 16;
  const x1 = (centerCx + chunkRadius + 1) * 16 - 1;
  const z0 = (centerCz - chunkRadius) * 16;
  const z1 = (centerCz + chunkRadius + 1) * 16 - 1;
  const width = x1 - x0 + 1;

  const cells = [];
  let queries = 0;
  let unknown = 0;
  let partial = false;
  let prevTops = new Array(width).fill(null);

  for (let z = z0; z <= z1; z++) {
    if (Date.now() > deadline) { partial = true; break; }
    // Per-column walk state for this row.
    const cols = [];
    for (let i = 0; i < width; i++) {
      const seed = prevTops[i];
      cols.push({
        x: x0 + i,
        y: Math.max(-64, Math.min(200, seed === null ? startY : seed + 6)),
        phase: 'down',       // down: looking for first non-air; up: confirming top
        sawAirAbove: false,
        found: null,
        done: false,
        steps: 0,
      });
    }
    let active = cols.filter((c) => !c.done);
    while (active.length) {
      if (Date.now() > deadline) { partial = true; break; }
      // One probe round for every active column, split into socket batches.
      const probes = active.map((c) => ({ cmd: 'block', x: c.x, y: c.y, z }));
      const results = [];
      for (let i = 0; i < probes.length; i += batchSize) {
        const slice = probes.slice(i, i + batchSize);
        const res = await batch(slice);
        queries += slice.length;
        results.push(...res);
        if (Date.now() > deadline) { partial = true; break; }
      }
      if (partial) break;
      active.forEach((c, i) => {
        const r = results[i];
        const name = r && r.ok && r.result ? (r.result.name || null) : null;
        c.steps++;
        if (name === null) { c.done = true; c.unknown = true; return; } // unloaded
        if (c.phase === 'down') {
          if (AIR.has(name)) {
            c.sawAirAbove = true;
            c.y--;
            if (c.y < -64) { c.done = true; c.void = true; }
          } else {
            c.found = { x: c.x, y: c.y, z, name };
            if (c.sawAirAbove) c.done = true;
            else { c.phase = 'up'; c.y++; } // started inside terrain: find its top
          }
        } else { // up
          if (AIR.has(name)) c.done = true;
          else {
            c.found = { x: c.x, y: c.y, z, name };
            c.y++;
            if (c.y > 320) c.done = true;
          }
        }
        if (c.steps > 260) c.done = true; // hard bound per column
      });
      active = cols.filter((c) => !c.done);
    }
    const tops = new Array(width).fill(null);
    cols.forEach((c, i) => {
      if (c.found) { cells.push(c.found); tops[i] = c.found.y; }
      else if (c.unknown || !c.void) unknown++;
    });
    prevTops = tops.map((t, i) => (t === null ? prevTops[i] : t));
    if (opts.onProgress) {
      opts.onProgress({
        z, rowsDone: z - z0 + 1, rowsTotal: z1 - z0 + 1,
        cells: cells.length, unknown, queries, partial,
      });
    }
    if (partial) break;
  }

  const totalColumns = width * (z1 - z0 + 1);
  return {
    centerCx, centerCz, chunkRadius,
    bounds: { x0, x1, z0, z1 },
    cells, unknown, queries, partial,
    totalColumns,
    coverage: totalColumns ? cells.length / totalColumns : 0,
    fetchedAt: new Date(opts.now || Date.now()).toISOString(),
  };
}

function loadTerrainCache(cacheFile = DEFAULT_CACHE_FILE) {
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!data || !Array.isArray(data.cells)) return null;
    return {
      fetchedAt: data.fetchedAt || null,
      centerCx: data.centerCx ?? null,
      centerCz: data.centerCz ?? null,
      cells: data.cells.filter((c) => c && Number.isFinite(c.x) && Number.isFinite(c.z)
        && Number.isFinite(c.y) && typeof c.name === 'string'),
    };
  } catch (_) {
    return null;
  }
}

// Merge freshly sampled cells over the cache and persist.  Returns the
// merged cache object.  Cache write failures are non-fatal for the map.
function mergeTerrainCache(fresh, cacheFile = DEFAULT_CACHE_FILE) {
  const prev = loadTerrainCache(cacheFile);
  const byKey = new Map();
  if (prev) for (const c of prev.cells) byKey.set(cellKey(c.x, c.z), c);
  for (const c of fresh.cells || []) byKey.set(cellKey(c.x, c.z), c);
  let cells = [...byKey.values()];
  if (cells.length > MAX_CACHE_CELLS) {
    // Keep the cells nearest the latest sample centre.
    const cx = (fresh.centerCx ?? 0) * 16 + 8;
    const cz = (fresh.centerCz ?? 0) * 16 + 8;
    cells.sort((a, b) => ((a.x - cx) ** 2 + (a.z - cz) ** 2) - ((b.x - cx) ** 2 + (b.z - cz) ** 2));
    cells = cells.slice(0, MAX_CACHE_CELLS);
  }
  const merged = {
    fetchedAt: fresh.fetchedAt || new Date().toISOString(),
    centerCx: fresh.centerCx ?? (prev && prev.centerCx),
    centerCz: fresh.centerCz ?? (prev && prev.centerCz),
    cells,
  };
  try {
    const tmp = `${cacheFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(merged));
    fs.renameSync(tmp, cacheFile);
  } catch (_) {}
  return merged;
}

function terrainIndex(cells) {
  const map = new Map();
  for (const c of cells || []) map.set(cellKey(c.x, c.z), c);
  return map;
}

module.exports = {
  fetchTerrain, loadTerrainCache, mergeTerrainCache, terrainIndex,
  cellKey, DEFAULT_CACHE_FILE, AIR,
};
