'use strict'
// 使い方は README.md を参照。
//   node run.js                      全部測って baseline.json（修正前の数字）と並べる
//   node run.js --only dig,goto      一部だけ
//   node run.js --agent ../old.js    別の agent.js を測る
//   node run.js --save result.json   結果を保存する
const fs = require('fs'); const path = require('path')
const { Lab, sleep, agentDir } = require('./lab')

const argv = process.argv.slice(2)
const option = (name, fallback) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : fallback }
const agent = path.resolve(option('agent', path.join(agentDir, 'agent.js')))
const keepLogs = argv.includes('--keep-logs')

const TOP = 40; const BOTTOM = 37
const jobParams = { chunkX: -13, chunkZ: 16, yTop: TOP, yBottom: BOTTOM, maxBlocks: 10000, chest: null, reset: true, force: true, timeoutMs: 3600000 }

async function withLab (options, body) {
  const lab = new Lab({ agent, ...options })
  try { await lab.start(); return await body(lab) } finally { if (keepLogs) console.log('  ログ:', lab.dir); lab.stop(keepLogs) }
}
const common = s => ({ seconds: s.seconds, stalls: s.stalls, stallSec: s.stallSec, falls: s.falls, maxFall: s.maxFall, replans: s.replans, deaths: s.deaths, cpuPct: s.cpuPct })

// 4層（1024マス）を掘り終えるか、制限時間まで
function dig (options, limit = 330) {
  return () => withLab({ server: { efficiency: 5, ...options } }, async lab => {
    const before = (await lab.remaining(TOP, BOTTOM)).length
    await lab.reset(); await lab.api('runSkill', { skill: 'chunk_dig', params: jobParams })
    const start = Date.now(); let state = null; let finished = false
    while (Date.now() - start < limit * 1000 && lab.exited === undefined) {
      await sleep(300); const s = lab.digState(); if (!s) continue
      if (s.yTop < TOP) { finished = true; break } // 次の4層に進んだ
      state = s; if (s.complete) { finished = true; break }
    }
    const s = await lab.snapshot(); const key = c => c.join(',')
    const stairs = (state?.stairs || []).map(c => [c.x, c.y, c.z]).filter(c => c[1] >= BOTTOM); const kept = new Set(stairs.map(key))
    const left = (await lab.remaining(TOP, BOTTOM)).filter(c => !kept.has(key(c)))
    const placed = await lab.placed(66, 20)
    const result = { ok: finished && left.length <= before * 0.01 && !s.falls && !placed.length, ...common(s), perMin: Math.round((before - left.length - stairs.length) / s.seconds * 60), left: left.length, total: before, placed: placed.length, stairs: stairs.length, moves: s.gotos }
    if (finished && stairs.length) { // 階段だけで一番上の段まで登り、また底へ降りられるか
      await lab.api('setMemory', { memory: { chunkDigAuto: false } }); await lab.api('stop')
      const top = stairs[0]; const floor = await lab.position()
      const up = await lab.api('goto', { x: top[0] + 0.5, y: top[1] + 1, z: top[2] + 0.5, range: 0.5, timeoutMs: 20000 }).then(() => true, () => false)
      const down = up && await lab.api('goto', { x: floor.x, y: BOTTOM, z: floor.z, range: 1.5, timeoutMs: 20000 }).then(() => true, () => false)
      result.stairsWalkable = up && down; result.ok = result.ok && result.stairsWalkable
    }
    return result
  })
}

// 掘る層から離れた所で掘削を頼まれた時に、足場なしで層まで戻って掘り始めるか。水流もはしごもない世界で測る
function comeBack (bot, limit = 180) {
  return () => withLab({ server: { efficiency: 5, world: { elevator: 'none' }, spawn: { bot, other: [-178.5, 66, 253.5] } } }, async lab => {
    await lab.reset(); await lab.api('runSkill', { skill: 'chunk_dig', params: jobParams }); let dug = 0
    for (let i = 0; i < limit * 2 && dug < 32; i++) { await sleep(500); dug = lab.digState()?.dug || 0 }
    const s = await lab.snapshot(); const placed = (await lab.placed(66, 20)).length
    return { ok: dug >= 32 && !s.falls && !placed, ...common(s), placed }
  })
}

// 「!階段を掘って」で地上までつなぎ、自分で層に戻って掘り続け、「!こっちきて」で階段を登って来て、「!掘削を続けて」でまた戻るか
const stairs = () => withLab({ server: { efficiency: 5, world: { elevator: 'none' } } }, async lab => {
  const f = await lab.friend(); await lab.api('runSkill', { skill: 'chunk_dig', params: jobParams })
  const until = async (seconds, test) => { for (let i = 0; i < seconds * 4; i++) { await sleep(250); if (await test()) return true } return false }
  const standing = async test => { const p = await lab.position(); return p.onGround && !p.inWater && test(p) }
  await until(40, () => (lab.digState()?.dug || 0) >= 32)
  await lab.reset(); await lab.chat('Friend', '!階段を掘って')
  const built = await until(120, () => standing(p => p.y >= 65.5)); const at = (await lab.snapshot()).seconds
  const before = lab.digState().dug
  const digsMore = from => until(90, () => lab.digState().dug >= from + 32)
  const back = built && await digsMore(before)
  if (back) await lab.chat('Friend', '!こっちきて')
  const came = back && await until(60, () => standing(p => p.y >= 65.5 && Math.hypot(p.x - f.entity.position.x, p.z - f.entity.position.z) < 3.2))
  await sleep(2500); const paused = lab.digState().dug; if (came) await lab.chat('Friend', '!掘削を続けて')
  const resumed = came && await digsMore(paused)
  const s = await lab.snapshot(); const placed = (await lab.placed(66, 20)).length
  return { ok: resumed && !s.falls && !placed, ...common(s), placed, note: built ? `階段づくり${Math.round(at)}秒${back ? '、層に戻れた' : '、層に戻れない'}${came ? '、登って来られた' : ''}${resumed ? '、掘削に戻れた' : ''}` : '階段を作れない' }
})

// 平らな地面で50マス先へ。命令はチャットから
const goto = () => withLab({ server: { spawn: { bot: [-240.5, 66, 240.5], other: [-236.5, 66, 244.5] } } }, async lab => {
  await lab.friend(); await lab.reset(); await lab.chat('Friend', '!x=-190 y=66 z=240へ行って')
  let arrived = false
  for (let i = 0; i < 240 && !arrived; i++) { await sleep(250); const p = await lab.position(); arrived = Math.hypot(p.x + 189.5, p.z - 240.5) < 1.6 && /到着しました/.test(lab.log()) }
  const s = await lab.snapshot(); return { ok: arrived && s.seconds < 15 && !s.stalls, ...common(s) }
})

// 歩いて離れていく人を12秒追いかける
const follow = () => withLab({ server: { spawn: { bot: [-240.5, 66, 240.5], other: [-236.5, 66, 240.5] } } }, async lab => {
  const f = await lab.friend(); await lab.reset(); await lab.chat('Friend', '!ついてきて'); await sleep(300)
  await f.look(-Math.PI / 2, 0, true); f.setControlState('forward', true); let widest = 0
  for (let i = 0; i < 48; i++) { await sleep(250); const p = await lab.position(); if (i >= 8) widest = Math.max(widest, f.entity.position.x - p.x) }
  f.setControlState('forward', false); const s = await lab.snapshot()
  return { ok: widest < 7, ...common(s), gap: +widest.toFixed(1) }
})

// 深い穴の底から、地上にいる人の所へ
function come (elevator, bot, other, limit = 75) {
  return () => withLab({ server: { world: { elevator }, spawn: { bot, other } } }, async lab => {
    const f = await lab.friend(); await lab.reset(); await lab.chat('Friend', '!こっちきて'); let arrived = false
    for (let i = 0; i < limit * 4 && !arrived; i++) { await sleep(250); const p = await lab.position(); arrived = p.onGround && !p.inWater && p.y >= 65.5 && Math.hypot(p.x - f.entity.position.x, p.z - f.entity.position.z) < 3.2 }
    const s = await lab.snapshot(); return { ok: arrived, ...common(s) }
  })
}

// 45段のはしごを登って降りる
const ladder = () => withLab({ server: { world: { elevator: 'none', ladder: true }, spawn: { bot: [-184.5, 21, 262.5], other: [-178.5, 66, 253.5] } } }, async lab => {
  await lab.reset()
  const up = await lab.api('goto', { x: -185.5, y: 66, z: 254.5, range: 1, timeoutMs: 45000 }).then(() => true, () => false)
  const highest = (await lab.position()).y
  const down = up && await lab.api('goto', { x: -184.5, y: 21, z: 262.5, range: 1, timeoutMs: 45000 }).then(() => true, () => false)
  const s = await lab.snapshot(); return { ok: up && down, ...common(s), highest }
})

// 掘削中に穴へ落ちている状態から、チャットで「上がって」。水面で足場に立てるまでを見る
function climb (elevator, phrase) {
  return () => withLab({ server: { world: { elevator, ladder: elevator === 'none' }, spawn: { bot: [-181.5, 21, 261.5], other: [-178.5, 66, 253.5] } } }, async lab => {
    await lab.friend(); await lab.api('runSkill', { skill: 'chunk_dig', params: jobParams }); await sleep(1500)
    await lab.reset(); await lab.chat('Friend', phrase); let standing = false
    for (let i = 0; i < 240 && !standing; i++) { await sleep(250); const p = await lab.position(); standing = p.onGround && !p.inWater && p.y >= 64.5 }
    const s = await lab.snapshot(); return { ok: standing, ...common(s), highest: (await lab.position()).y }
  })
}

// 歩いては行けない場所を指定した時の、探索の重さ
const unreachable = () => withLab({ server: { spawn: { bot: [-200.5, 66, 250.5], other: [-178.5, 66, 253.5] } } }, async lab => {
  await lab.reset(); await lab.api('goto', { x: -200.5, y: 41, z: 264.5, range: 1, timeoutMs: 12000 }).catch(() => {})
  const s = await lab.snapshot(); return { ok: s.seconds < 4 && s.cpuPct < 60, ...common(s), stalls: 0 }
})

// 許可していない人の「!」は無視し、許可した人の「!」には従う
const permission = () => withLab({ server: { world: { neighbourPit: false } } }, async lab => {
  const digging = () => lab.api('executionStatus').then(e => e.runningSkills.some(k => k.name === 'chunk_dig'))
  await lab.api('runSkill', { skill: 'chunk_dig', params: jobParams }); await sleep(3000); await lab.reset()
  await lab.chat('Stranger', '!止まって'); await sleep(1500); const ignored = await digging()
  await lab.chat('Friend', '!止まって'); await sleep(1500); const obeyed = !(await digging())
  const s = await lab.snapshot(); return { ok: ignored && obeyed, ...common(s), ignored, obeyed }
})

const scenarios = {
  dig: ['掘削（隣に深い穴）', dig({})],
  caves: ['掘削（空洞15%）', dig({ world: { caves: 0.15 } })],
  ravine: ['掘削（深さ20の裂け目）', dig({ world: { ravine: true } })],
  cavern: ['掘削（真下に大きな空洞）', dig({ world: { cavern: true } })],
  gravel: ['掘削（砂利まじり）', dig({ world: { gravel: true } })],
  refuse: ['掘削（5%がサーバーに取り消される）', dig({ refuse: 0.05 })],
  fromSurface: ['地上から掘る層へ（水流なし）', comeBack([-200.5, 66, 250.5])],
  fromPit: ['隣の深い穴の底から掘る層へ（水流なし）', comeBack([-182.5, 21, 262.5])],
  stairs: ['「階段を掘って」で地上と往復', stairs],
  goto: ['50マス先へ移動', goto],
  follow: ['ついてきて', follow],
  comeBubble: ['こっちきて（泡のエレベーター）', come('bubble', [-182.5, 21, 260.5], [-178.5, 66, 253.5])],
  comeWater: ['こっちきて（水のエレベーター）', come('water', [-182.5, 21, 260.5], [-178.5, 66, 253.5])],
  comeFar: ['こっちきて（エレベーターから遠い）', come('bubble', [-190.5, 21, 269.5], [-206.5, 66, 252.5], 90)],
  ladder: ['はしご45段の往復', ladder],
  climbWater: ['掘削中に「水流で上がって」（水）', climb('water', '!水流エレベーターで上がって')],
  climbBubble: ['掘削中に「水流で上がって」（泡）', climb('bubble', '!水流エレベーターで上がって')],
  climbLadder: ['掘削中に「はしごで上がって」', climb('none', '!はしごで上がって')],
  unreachable: ['行けない場所の探索', unreachable],
  permission: ['許可のない人の「!」', permission]
}

const notes = r => [
  r.perMin !== undefined ? `${r.perMin}個/分` : null, r.left !== undefined ? `掘り残し${r.left}/${r.total}` : null, r.stairs ? `階段${r.stairs}段${r.stairsWalkable ? '（往復できた）' : '（往復できない）'}` : null,
  r.placed ? `置いた${r.placed}` : null, r.gap !== undefined ? `最大距離${r.gap}` : null, r.highest !== undefined ? `高さ${r.highest}` : null, r.note || null, r.cpuPct > 25 ? `CPU${r.cpuPct}%` : null, r.error || null
].filter(Boolean).join('、')
const cell = (r, k) => r ? String(r[k] ?? '-') : '-'

async function main () {
  const only = option('only'); const names = only ? only.split(',') : Object.keys(scenarios)
  const unknown = names.filter(n => !scenarios[n]); if (unknown.length) throw new Error('知らないシナリオ: ' + unknown.join(', ') + '。使えるのは ' + Object.keys(scenarios).join(', '))
  const file = path.join(__dirname, 'baseline.json')
  const baseline = !argv.includes('--no-compare') && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
  const results = {}
  console.log('測定するファイル: ' + agent + '\n')
  console.log('| シナリオ | 判定 | 秒 | 停滞 | 落下 | 再計画 | 死亡 | メモ |\n|---|---|---|---|---|---|---|---|')
  const row = (title, mark, r) => console.log(`| ${title} | ${mark} | ${cell(r, 'seconds')} | ${cell(r, 'stalls')} | ${cell(r, 'falls')} | ${cell(r, 'replans')} | ${cell(r, 'deaths')} | ${notes(r)} |`)
  for (const name of names) {
    const [title, run] = scenarios[name]; let r
    try { r = await run() } catch (e) { r = { ok: false, error: String(e.message || e).slice(0, 120) } }
    results[name] = r
    if (baseline?.results[name]) row(title + '（修正前）', baseline.results[name].ok ? '○' : '×', baseline.results[name])
    row(title, r.ok ? '○' : '×', r)
  }
  if (option('save')) { fs.writeFileSync(option('save'), JSON.stringify({ measuredAt: new Date().toISOString(), label: option('label', path.basename(agent)), results }, null, 1) + '\n'); console.log('\n保存しました: ' + option('save')) }
  const failed = names.filter(n => !results[n].ok); console.log(`\n${names.length - failed.length}/${names.length} 合格` + (failed.length ? '。不合格: ' + failed.join(', ') : ''))
  process.exit(failed.length ? 1 : 0)
}
main().catch(e => { console.error(String(e.stack || e)); process.exit(2) })
