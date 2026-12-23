'use strict'
// 毎回まったく同じ採掘場を作る。座標は本番の穴に合わせてある。
//
//   西の穴  x=-208..-193  z=256..271   これから掘る 16×16
//   東の穴  x=-192..-177  z=256..271   掘り終えた深い穴。北東の角に水流エレベーター
//   地表    y=65（立つ高さは 66）
const SURFACE = 65
const WEST = { x0: -208, x1: -193, z0: 256, z1: 271 }
const EAST = { x0: -192, x1: -177, z0: 256, z1: 271 }
const ELEVATOR = { x: -177, z: 256 }
const LADDER = { x: -186, z: 256 }

const inside = (r, x, z) => x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1

// 種が同じなら必ず同じ並びになる乱数
function random (seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6D2B79F5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 曲がりながら伸びるトンネルを、4層のうち share の割合が空洞になるまで掘る
function carveCaves (yTop, share, seed) {
  const cells = new Set()
  if (!(share > 0)) return cells
  const r = random(seed); const target = 16 * 16 * 4 * share; let n = 0
  while (n < target) {
    let x = WEST.x0 + r() * 16; let y = yTop - 5 + r() * 7; let z = WEST.z0 + r() * 16
    let heading = r() * Math.PI * 2; const length = 6 + r() * 10; const radius = 1.2 + r() * 1.3
    for (let k = 0; k < length; k++) {
      for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) {
        if (dx * dx + dy * dy * 1.4 + dz * dz > radius * radius) continue
        const cx = Math.floor(x + dx); const cy = Math.floor(y + dy); const cz = Math.floor(z + dz)
        if (!inside(WEST, cx, cz) || cy > yTop) continue
        const key = cx + ',' + cy + ',' + cz
        if (!cells.has(key)) { cells.add(key); if (cy > yTop - 4) n++ }
      }
      x += Math.cos(heading); z += Math.sin(heading); y += (r() - 0.5) * 0.8; heading += (r() - 0.5) * 0.7
    }
  }
  return cells
}

// 前の版が「届かない」と飛ばした岩が、掘り終えたはずの上の層に残っている様子。1列ずつ往復する順番で、数個から二十数個ずつ続けて残す
function leaveDebris (yTop, share, seed) {
  const cells = new Set(); if (!(share > 0)) return cells
  const r = random(seed)
  for (let y = yTop + 1; y <= SURFACE; y++) {
    let keep = r() < share; let left = Math.ceil(r() * 24)
    for (let i = 0; i < 256; i++) {
      const row = i >> 4; const x = row % 2 ? WEST.x0 + (i & 15) : WEST.x1 - (i & 15)
      if (keep) cells.add(x + ',' + y + ',' + (WEST.z0 + row))
      if (--left <= 0) { keep = !keep; left = Math.ceil((4 + r() * 20) * (keep ? 1 : (1 - share) / share)) }
    }
  }
  return cells
}

function createWorld (registry, options = {}) {
  const o = {
    yTop: 40, // 掘る4層のいちばん上
    caves: 0, // 空洞の割合（0〜1）
    seed: 4242,
    ravine: false, // 4層の下まで続く深さ20の裂け目
    cavern: false, // 4層のすぐ下に 12×12・高さ11 の空洞。いちばん下の層が、厚さ1の天井になる
    debris: 0, // 掘り終えたはずの上の層に残っている岩の割合（0〜1）
    neighbourPit: true, // 東の深い穴
    eastDepth: 20, // 東の穴の床
    elevator: 'bubble', // bubble=ソウルサンドの泡 / water=水だけ / plugged=途中が石で塞がった水 / none
    ladder: false,
    gravel: false, // 掘る4層に砂利の塊を混ぜる
    ...options
  }
  const Block = require('prismarine-block')(registry)
  const id = name => registry.blocksByName[name].defaultState
  const withProps = (name, props) => Block.fromProperties(name, props, 0).stateId
  const S = {
    stone: id('stone'), deepslate: id('deepslate'), grass: id('grass_block'), bedrock: id('bedrock'), water: id('water'), soulSand: id('soul_sand'), gravel: id('gravel'),
    bubble: withProps('bubble_column', { drag: false }), ladder: withProps('ladder', { facing: 'south', waterlogged: false })
  }
  const caves = carveCaves(o.yTop, o.caves, o.seed)
  const debris = leaveDebris(o.yTop, o.debris, o.seed)

  function stateAt (x, y, z) {
    if (y <= -64) return S.bedrock
    if (y > SURFACE) return 0
    const pit = o.neighbourPit
    if (pit && o.elevator !== 'none' && x === ELEVATOR.x && z === ELEVATOR.z) {
      if (y === o.eastDepth) return o.elevator === 'bubble' ? S.soulSand : S.stone
      if (y > o.eastDepth) {
        if (o.elevator === 'plugged' && (y === 50 || y === 51)) return S.stone
        return o.elevator === 'bubble' ? S.bubble : S.water
      }
    }
    if (pit && inside(EAST, x, z) && y > o.eastDepth) {
      // エレベーターの囲い。下の2マスだけ出入り口として開けておく
      const besideShaft = Math.abs(x - ELEVATOR.x) + Math.abs(z - ELEVATOR.z) === 1
      if (o.elevator !== 'none' && besideShaft && y > o.eastDepth + 2 && y < SURFACE) return S.stone
      if (o.ladder && x === LADDER.x && z === LADDER.z) return S.ladder
      return 0
    }
    if (inside(WEST, x, z)) {
      if (y > o.yTop) return debris.has(x + ',' + y + ',' + z) && !(o.debrisFree && Math.hypot(x + 0.5 - o.debrisFree[0], z + 0.5 - o.debrisFree[2]) < 2 && Math.abs(y - o.debrisFree[1]) < 3) ? S.stone : 0
      if (o.ravine && x >= -203 && x <= -201 && z >= 259 && z <= 268 && y > o.yTop - 20) return 0
      if (o.cavern && x >= -206 && x <= -195 && z >= 258 && z <= 269 && y <= o.yTop - 4 && y > o.yTop - 15) return 0
      if (caves.has(x + ',' + y + ',' + z)) return 0
      if (o.gravel && y <= o.yTop && y > o.yTop - 4 && x >= -199 && x <= -196 && z >= 262 && z <= 265) return S.gravel
    }
    if (y === SURFACE) return S.grass
    return y < 0 ? S.deepslate : S.stone
  }

  function generator () {
    const Chunk = require('prismarine-chunk')(registry)
    const { Vec3 } = require('vec3')
    return (chunkX, chunkZ) => {
      const chunk = new Chunk({ minY: -64, worldHeight: 384 }); const v = new Vec3(0, 0, 0)
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = -64; y <= SURFACE; y++) {
        const state = stateAt(chunkX * 16 + x, y, chunkZ * 16 + z)
        if (state) { v.x = x; v.y = y; v.z = z; chunk.setBlockStateId(v, state) }
      }
      return chunk
    }
  }
  return { options: o, stateAt, generator }
}

module.exports = { createWorld, SURFACE, WEST, EAST, ELEVATOR, LADDER }
