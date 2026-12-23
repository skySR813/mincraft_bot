'use strict'
// `node -r` で agent.js より先に読み込む計測係。ボットの判断には一切手を加えない。
// 古い agent.js にもそのまま使えるので、修正前後を同じ物差しで比べられる。
const path = require('path')
const { performance, monitorEventLoopDelay } = require('perf_hooks')
const modules = path.join(__dirname, '..', '..', 'linux-agent', 'node_modules')
const mineflayer = require(path.join(modules, 'mineflayer'))

const STALL_MS = 2000 // これ以上、掘りも動きもしなければ「停滞」1回
const FALL_BLOCKS = 4 // これ以上の高さを落ちたら「落下」1回（3マスまでは無傷）

let bot = null
let m = null
let cpuStart = null
const delay = monitorEventLoopDelay({ resolution: 5 }); delay.enable()

function reset () {
  m = { startedAt: performance.now(), ticks: 0, distance: 0, sprintTicks: 0, digs: 0, digMs: 0, digErrors: {}, gotos: 0, gotoMs: 0, gotoFailed: 0, replans: 0, stops: 0, stalls: 0, stallMs: 0, falls: 0, maxFall: 0, fallAt: [], deaths: 0, path: [] }
  cpuStart = process.cpuUsage(); delay.reset()
}
reset()

function snapshot () {
  const elapsed = performance.now() - m.startedAt; const cpu = process.cpuUsage(cpuStart)
  return {
    seconds: +(elapsed / 1000).toFixed(1),
    cpuPct: +((cpu.user + cpu.system) / 10 / elapsed).toFixed(1),
    tickLossPct: +Math.max(0, 100 * (1 - m.ticks / (elapsed / 50))).toFixed(1),
    loopMaxMs: Math.round(delay.max / 1e6),
    distance: Math.round(m.distance), sprintPct: m.ticks ? Math.round(100 * m.sprintTicks / m.ticks) : 0,
    digs: m.digs, digSec: +(m.digMs / 1000).toFixed(1), digErrors: m.digErrors,
    gotos: m.gotos, gotoSec: +(m.gotoMs / 1000).toFixed(1), gotoFailed: m.gotoFailed, replans: m.replans, stops: m.stops,
    stalls: m.stalls, stallSec: +(m.stallMs / 1000).toFixed(1), falls: m.falls, maxFall: m.maxFall, fallAt: m.fallAt, deaths: m.deaths,
    path: m.path
  }
}

function timed (object, name, done) {
  const original = object[name]
  object[name] = async function (...args) {
    const start = performance.now()
    try { const r = await original.apply(this, args); done(performance.now() - start, null); return r } catch (e) { done(performance.now() - start, e); throw e }
  }
}
function counted (object, name, key) {
  const original = object[name]
  object[name] = function (...args) { m[key]++; return original.apply(this, args) }
}

const createBot = mineflayer.createBot
mineflayer.createBot = options => {
  bot = createBot(options)
  bot.once('spawn', () => {
    let digging = 0; let lastDig = 0
    const dig = bot.dig
    bot.dig = async function (...args) {
      const start = performance.now(); digging++
      try { return await dig.apply(this, args) } catch (e) { const k = String(e.message).slice(0, 60); m.digErrors[k] = (m.digErrors[k] || 0) + 1; throw e } finally { digging--; lastDig = performance.now(); m.digs++; m.digMs += lastDig - start }
    }
    timed(bot.pathfinder, 'goto', (ms, e) => { m.gotos++; m.gotoMs += ms; if (e) m.gotoFailed++ })
    counted(bot.pathfinder, 'getPathTo', 'replans'); counted(bot.pathfinder, 'stop', 'stops')
    bot.on('death', () => { m.deaths++ })
    // エンチャントの不具合で bot.dig が失敗した時の予備の掘り方も「掘っている」に数える
    const write = bot._client.write.bind(bot._client)
    bot._client.write = (name, ...rest) => { if (name === 'block_dig') lastDig = performance.now(); return write(name, ...rest) }

    let last = bot.entity.position.clone(); let anchor = last.clone(); let anchorAt = performance.now(); let counting = false
    let groundY = last.y; let fastest = 0
    bot.on('physicsTick', () => {
      const p = bot.entity.position; const now = performance.now(); m.ticks++
      m.distance += p.distanceTo(last); last = p.clone()
      if (bot.getControlState('sprint')) m.sprintTicks++
      if (m.ticks % 10 === 0) m.path.push([+p.x.toFixed(1), +p.y.toFixed(1), +p.z.toFixed(1)])
      if (p.distanceTo(anchor) > 0.5 || digging || now - lastDig < 600) { anchor = p.clone(); anchorAt = now; counting = false } else if (now - anchorAt > STALL_MS) {
        if (!counting) { counting = true; m.stalls++; m.stallMs += STALL_MS } else m.stallMs += 50
      }
      const wet = bot.entity.isInWater
      fastest = Math.min(fastest, bot.entity.velocity.y)
      if (bot.entity.onGround || wet) {
        const drop = groundY - p.y
        // はしごや水中の下降は遅いので、速さで本当の落下だけを拾う
        if (drop >= FALL_BLOCKS - 0.1 && fastest < -0.65) { m.falls++; m.maxFall = Math.max(m.maxFall, Math.round(drop)); m.fallAt.push([Math.round(p.x), Math.round(groundY), Math.round(p.y), Math.round(p.z)]) }
        groundY = p.y; fastest = 0
      }
    })
  })
  return bot
}

process.on('message', async msg => {
  let result
  try {
    if (msg.cmd === 'reset') { reset(); result = true }
    if (msg.cmd === 'snapshot') result = snapshot()
    if (msg.cmd === 'position') { const p = bot.entity.position; result = { x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2), onGround: bot.entity.onGround, inWater: !!bot.entity.isInWater } }
    if (msg.cmd === 'ready') result = !!(bot && bot.entity && bot.entity.position && bot.entity.onGround && bot.pathfinder && bot.inventory.items().length >= 4)
    if (msg.cmd === 'sees') result = !!bot.players[msg.name]?.entity
  } catch (e) { result = { error: e.message } }
  process.send({ id: msg.id, result })
})
