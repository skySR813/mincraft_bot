'use strict'
// テスト用サーバー。lab.js から子プロセスとして起動される。
// 本物のサーバーとの違い: 敵・落下ダメージ・落ちたアイテム・流れる水・通信の遅れがない。
const { Vec3 } = require('vec3')
const squid = require('flying-squid')
const { createWorld, WEST } = require('./world')

const VERSION = '1.21.4'
const config = JSON.parse(process.env.LAB_SERVER || '{}')
const port = config.port || 25600
const botName = config.botName || 'HelperBot'
const spawn = config.spawn || { bot: [-200.5, 41, 264.5], other: [-178.5, 66, 253.5] }

const registry = require('prismarine-registry')(VERSION)
const Item = require('prismarine-item')(registry)
const world = createWorld(registry, config.world)
squid.generations.quarry = world.generator

const server = squid.createMCServer({
  motd: 'lab', port, 'max-players': 10, 'online-mode': false, logging: false, gameMode: 0, difficulty: 0,
  generation: { name: 'quarry', options: { seed: 1 } }, kickTimeout: 60000, plugins: {}, modpe: false, 'view-distance': 6,
  'player-list-text': { header: { text: '' }, footer: { text: '' } }, 'everybody-op': true, 'max-entities': 100, version: VERSION, noConsoleOutput: true
})
server.on('error', e => console.log('server error', e.message))
server.on('clientError', (_client, e) => console.log('client error', e.message))
process.on('uncaughtException', e => console.log('uncaught', String(e.stack).split('\n').slice(0, 3).join(' | ')))

function enchantedTool (name, efficiency) {
  const item = new Item(registry.itemsByName[name].id, 1)
  if (efficiency) {
    // 1.20.5以降のサーバーが実際に送ってくる形
    item.components = [{ type: 'enchantments', data: { enchantments: [{ id: registry.enchantmentsByName.efficiency.id, level: efficiency }], showTooltip: true } }]
    item.componentMap = new Map(item.components.map(c => [c.type, c]))
  }
  return item
}

server.on('newPlayer', player => {
  const isBot = player._client.username === botName
  // flying-squid は 1.21 系でプレイヤーの種類番号を間違えて送るので直す（直さないと相手が見えない）
  const write = player._client.write.bind(player._client)
  player._client.write = (name, data, ...rest) => {
    if (name === 'spawn_entity' && server.players.some(p => p.uuid === data.objectUUID)) data = { ...data, type: registry.entitiesByName.player.id }
    return write(name, data, ...rest)
  }
  player.findSpawnPoint = async () => { player.spawnPoint = new Vec3(...(isBot ? spawn.bot : spawn.other)) }

  // 掘削: 届いた「掘り終わり」をそのまま受け付ける。refuse の割合だけ拒否して元に戻す（通信の乱れの再現）
  for (const listener of player._client.listeners('block_dig')) player._client.removeListener('block_dig', listener)
  let refused = 0; let finished = 0
  player._client.on('block_dig', async ({ location, status, sequence }) => {
    if (status > 2) return
    const pos = new Vec3(location.x, location.y, location.z)
    if (status === 2) {
      const block = await player.world.getBlock(pos)
      if (block.type !== 0) {
        finished++
        if (config.refuse && refused < finished * config.refuse) { refused++; setTimeout(() => player.sendBlock(pos, block.stateId), 120) } else {
          await player.world.setBlockStateId(pos, 0)
          for (const p of server.players) p.sendBlock(pos, 0)
        }
      }
    }
    player._client.write('acknowledge_player_digging', { sequenceId: sequence })
  })

  if (isBot) {
    setTimeout(() => {
      const give = (slot, item) => player._client.write('set_slot', { windowId: 0, stateId: 0, slot, item: Item.toNotch(item) })
      give(36, enchantedTool('diamond_pickaxe', config.efficiency))
      give(37, enchantedTool('diamond_shovel', config.efficiency))
      give(38, new Item(registry.itemsByName.cooked_beef.id, 64))
      give(39, new Item(registry.itemsByName.cobblestone.id, 32)) // 足場に使える石を持たせ、それでも置かないことを確かめる
    }, 1500)
  }
})

const answer = {
  say: async m => { server.broadcast(m.text); return true },
  // 西の穴の y0..y1 に残っているブロック
  remaining: async m => {
    const cells = []
    for (let y = m.y1; y <= m.y0; y++) for (let x = WEST.x0; x <= WEST.x1; x++) for (let z = WEST.z0; z <= WEST.z1; z++) {
      const b = await server.overworld.getBlock(new Vec3(x, y, z)); if (b.type !== 0) cells.push([x, y, z])
    }
    return cells
  },
  // 元の地形になかったブロック（＝ボットが置いたもの）
  placed: async m => {
    const cells = []
    for (let y = m.y1; y <= m.y0; y++) for (let x = WEST.x0 - 6; x <= -171; x++) for (let z = WEST.z0 - 6; z <= WEST.z1 + 6; z++) {
      const b = await server.overworld.getBlock(new Vec3(x, y, z)); if (b.type !== 0 && b.stateId !== world.stateAt(x, y, z)) cells.push([x, y, z, b.name])
    }
    return cells
  },
  setBlock: async m => { const pos = new Vec3(m.x, m.y, m.z); await server.overworld.setBlockStateId(pos, m.state); for (const p of server.players) p.sendBlock(pos, m.state); return true }
}
process.on('message', async m => {
  try { process.send({ id: m.id, result: await answer[m.cmd](m) }) } catch (e) { process.send({ id: m.id, error: e.message }) }
})
server.on('listening', () => { console.log('listening', port, JSON.stringify(config)); if (process.send) process.send({ ready: true }) })
