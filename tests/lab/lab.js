'use strict'
// サーバーとボットを1組起動して、指示を出したり数字を読んだりするための道具。
const { fork } = require('child_process')
const fs = require('fs'); const net = require('net'); const os = require('os'); const path = require('path')
const agentDir = path.join(__dirname, '..', '..', 'linux-agent')
const modules = path.join(agentDir, 'node_modules')
const mineflayer = require(path.join(modules, 'mineflayer'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer(); probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)) })
})

class Lab {
  constructor (options = {}) { this.options = options; this.seq = 0; this.waiting = new Map(); this.friends = [] }

  async start () {
    const { agent = path.join(agentDir, 'agent.js'), server = {}, env = {} } = this.options
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mincraft-lab-')); this.port = await freePort(); this.apiPort = await freePort()
    this.server = fork(path.join(__dirname, 'server.js'), [], { silent: true, env: { ...process.env, LAB_SERVER: JSON.stringify({ ...server, port: this.port }) } })
    this.server.stdout.pipe(fs.createWriteStream(path.join(this.dir, 'server.log'))); this.server.stderr.pipe(fs.createWriteStream(path.join(this.dir, 'server.err')))
    await new Promise((resolve, reject) => {
      this.server.on('message', m => { if (m.ready) resolve(); else this.settle(m) })
      this.server.on('exit', () => reject(new Error('テスト用サーバーが起動できませんでした。' + this.dir + ' の server.err を見てください')))
    })
    // 状態ファイルは一時フォルダに書かせる。本番の agent.env やログには触れない
    this.bot = fork(path.resolve(agent), [], {
      cwd: this.dir, silent: true, execArgv: ['-r', path.join(__dirname, 'instrument.js')],
      env: { ...process.env, NODE_PATH: modules, MC_HOST: '127.0.0.1', MC_PORT: String(this.port), MC_VERSION: '1.21.4', MC_USER: 'HelperBot', MC_AUTH: 'offline', MC_IDLE_ONLY: '1', MC_IDLE_EAT: '1', MC_CHUNK_DIG: '1', MC_NO_SCAFFOLD: '1', MC_CHAT_ALLOW: 'Friend', AGENT_TOKEN: 'lab', AGENT_BIND: '127.0.0.1', AGENT_PORT: String(this.apiPort), VIEWER: '0', ...env }
    })
    this.bot.stdout.pipe(fs.createWriteStream(path.join(this.dir, 'agent.log'))); this.bot.stderr.pipe(fs.createWriteStream(path.join(this.dir, 'agent.err')))
    this.bot.on('message', m => this.settle(m))
    this.bot.on('exit', code => { // 途中で落ちたら、返事を待っている所もすぐ失敗にする
      this.exited = code ?? -1
      for (const w of this.waiting.values()) w.reject(new Error('ボットが途中で終了しました。' + this.dir + ' の agent.err を見てください')); this.waiting.clear()
    })
    for (let i = 0; i < 80; i++) {
      await sleep(250)
      if (this.exited !== undefined) throw new Error('ボットが起動直後に終了しました。' + this.dir + ' の agent.err を見てください')
      if (await this.ask(this.bot, { cmd: 'ready' })) { await sleep(1500); return this }
    }
    throw new Error('ボットがサーバーに入れませんでした: ' + this.dir)
  }

  settle (m) { const w = this.waiting.get(m.id); if (!w) return; this.waiting.delete(m.id); m.error ? w.reject(new Error(m.error)) : w.resolve(m.result) }
  ask (child, message) { if (!child.connected) return Promise.reject(new Error('ボットかサーバーが止まっています')); const id = ++this.seq; return new Promise((resolve, reject) => { this.waiting.set(id, { resolve, reject }); child.send({ id, ...message }) }) }
  reset () { return this.ask(this.bot, { cmd: 'reset' }) }
  snapshot () { return this.ask(this.bot, { cmd: 'snapshot' }) }
  position () { return this.ask(this.bot, { cmd: 'position' }) }
  remaining (y0, y1) { return this.ask(this.server, { cmd: 'remaining', y0, y1 }) }
  placed (y0, y1) { return this.ask(this.server, { cmd: 'placed', y0, y1 }) }
  setBlock (x, y, z, state) { return this.ask(this.server, { cmd: 'setBlock', x, y, z, state }) }
  chat (name, text) { return this.ask(this.server, { cmd: 'say', text: `<${name}> ${text}` }) }

  // agent.js の TCP API（本番で Muse が使うのと同じ窓口）
  api (cmd, params = {}) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.apiPort, '127.0.0.1'); let buffer = ''; socket.setEncoding('utf8'); socket.on('error', reject)
      socket.on('data', chunk => {
        buffer += chunk; let i
        while ((i = buffer.indexOf('\n')) >= 0) {
          const reply = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1)
          if (reply.type === 'hello') { socket.write(JSON.stringify({ id: 1, token: 'lab', cmd, ...params }) + '\n'); continue }
          if (reply.id !== 1) continue
          socket.end(); reply.ok ? resolve(reply.result) : reject(new Error(reply.error))
        }
      })
    })
  }

  async friend (name = 'Friend') {
    const f = mineflayer.createBot({ host: '127.0.0.1', port: this.port, username: name, auth: 'offline', version: '1.21.4', hideErrors: true, checkTimeoutInterval: 3600000 }); f.on('error', () => {})
    await new Promise(resolve => f.once('spawn', resolve)); this.friends.push(f)
    for (let i = 0; i < 40 && !(await this.ask(this.bot, { cmd: 'sees', name })); i++) await sleep(250)
    await sleep(500); return f
  }

  log () { try { return fs.readFileSync(path.join(this.dir, 'agent.log'), 'utf8') } catch (_) { return '' } }
  digState () { try { return JSON.parse(fs.readFileSync(path.join(this.dir, 'chunk_dig_state.json'), 'utf8')) } catch (_) { return null } }
  stop (keep = false) {
    for (const f of this.friends) { try { f.end() } catch (_) {} }
    for (const child of [this.bot, this.server]) { try { child.kill('SIGKILL') } catch (_) {} }
    if (!keep && this.dir) { try { fs.rmSync(this.dir, { recursive: true, force: true }) } catch (_) {} }
  }
}
module.exports = { Lab, sleep, agentDir }
