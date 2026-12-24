// Verify negative-y section meshing + live viewer socket data (3008).
const path = require('path')
const base = path.join(__dirname, '..')
const { World } = require(path.join(base, 'node_modules/prismarine-viewer/viewer/lib/world'))
const { getSectionGeometry } = require(path.join(base, 'node_modules/prismarine-viewer/viewer/lib/models'))
const Chunk = require(path.join(base, 'node_modules/prismarine-chunk'))('1.21.4')
const mcData = require(path.join(base, 'node_modules/minecraft-data'))('1.21.4')
const blocksStates = require(path.join(base, 'node_modules/prismarine-viewer/public/blocksStates/1.21.4.json'))
const { Vec3 } = require(path.join(base, 'node_modules/vec3'))

// 1) Synthetic column: isolated stone at y=-10, deepslate floor patch at y=-13.
const column = new Chunk()
const stone = mcData.blocksByName.stone.defaultState
const deepslate = mcData.blocksByName.deepslate.defaultState
column.setBlockStateId(new Vec3(8, -10, 8), stone)
for (let x = 6; x <= 10; x++) for (let z = 6; z <= 10; z++) column.setBlockStateId(new Vec3(x, -13, z), deepslate)
console.log('column minY', column.minY, 'worldHeight', column.worldHeight, 'sections', column.sections.length)
const y = -16
console.log('old worker index sections[floor(y/16)] =', column.sections[Math.floor(y / 16)])
console.log('new worker index sections[floor((y-minY)/16)] exists =', !!column.sections[Math.floor((y - column.minY) / 16)])

const world = new World('1.21.4')
world.addColumn(0, 0, column.toJson())
const geo = getSectionGeometry(0, -16, 0, world, blocksStates)
console.log('section y=-16 geometry: sy', geo.sy, 'vertices', geo.positions.length / 3, 'indices', geo.indices.length)
if (!(geo.positions.length > 0)) { console.error('FAIL: no geometry for negative section'); process.exit(1) }

// 2) Live socket: version, bot position, loadChunk payloads carry minY=-64 / 24 sections.
const io = require(path.join(base, 'node_modules/socket.io-client'))
const socket = io('http://127.0.0.1:3008', { transports: ['websocket'] })
let chunks = 0; let checked = null; let pos = null; let version = null
const done = () => {
  console.log('socket version', version, 'botPos', pos && { x: +pos.x.toFixed(1), y: +pos.y.toFixed(1), z: +pos.z.toFixed(1) },
    'loadChunk count', chunks, 'sample chunk', checked)
  socket.close()
  process.exit(version && pos && chunks > 0 && checked && checked.minY === -64 && checked.sections === 24 ? 0 : 1)
}
socket.on('version', v => { version = v })
socket.on('position', p => { pos = p.pos })
socket.on('loadChunk', ({ x, z, chunk }) => {
  chunks++
  if (!checked) { const c = JSON.parse(chunk); checked = { x, z, minY: c.minY, worldHeight: c.worldHeight, sections: c.sections.length } }
  if (chunks >= 20 && pos) done()
})
socket.on('connect_error', e => { console.error('socket error', e.message); process.exit(1) })
setTimeout(done, 20000)
