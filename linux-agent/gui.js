// Bot GUI (LAN/Tailscale only). Proxies agent TCP API; agent token never leaves server.
const http = require('http');
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const dir = __dirname;
const env = {};
for (const line of fs.readFileSync(path.join(dir, 'agent.env'), 'utf8').split('\n')) {
  const i = line.indexOf('='); if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
}
const AGENT_PORT = parseInt(env.AGENT_PORT || '3210', 10);
const GUI_PORT = parseInt(process.env.GUI_PORT || '3009', 10);
const GUI_HOST = process.env.GUI_HOST || '0.0.0.0';

// GUI access token: stored in gui.token (chmod 600), generated once.
const tokenFile = path.join(dir, 'gui.token');
let guiToken;
if (fs.existsSync(tokenFile)) guiToken = fs.readFileSync(tokenFile, 'utf8').trim();
else { guiToken = crypto.randomBytes(12).toString('hex'); fs.writeFileSync(tokenFile, guiToken, { mode: 0o600 }); }

let seq = 0;
const pending = new Map();
let sock = null, buf = '';
function connectAgent() {
  sock = net.createConnection(AGENT_PORT, '127.0.0.1');
  sock.setEncoding('utf8');
  sock.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      } catch (_) {}
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => { sock = null; setTimeout(connectAgent, 2000); });
}
connectAgent();
function agentReq(cmd, params = {}) {
  return new Promise((resolve, reject) => {
    if (!sock) return reject(new Error('agent not connected'));
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, 20000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    sock.write(JSON.stringify({ id, token: env.AGENT_TOKEN, cmd, ...params }) + '\n');
  });
}

const SKILLS = [
  ['go_home', '家に帰る'], ['hunt_sheep', '羊を狩る'], ['hunt_food', '食料を狩る'],
  ['gather_wood', '木を集める'], ['gather_stone', '石を集める'], ['craft_tools', '道具を作る'],
  ['make_bed', 'ベッドを作る'], ['deposit_chest', 'チェストに預ける'], ['mine_iron', '鉄を掘る'],
  ['sleep', '寝る'], ['eat', '食べる'],
];
const html = `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Minecraft Bot GUI</title>
<style>
body{font-family:sans-serif;background:#16181d;color:#e8e8e8;margin:12px}
h1{font-size:18px} .grid{display:flex;flex-wrap:wrap;gap:12px}
.card{background:#22252d;border-radius:8px;padding:10px 14px;min-width:260px;flex:1}
.bar{height:12px;background:#333;border-radius:6px;overflow:hidden}.bar>div{height:100%}
button{margin:3px;padding:8px 10px;border:0;border-radius:6px;background:#3a6ea5;color:#fff;cursor:pointer}
button.stop{background:#a53a3a} input{width:70px;padding:6px}
pre{white-space:pre-wrap;font-size:12px;max-height:180px;overflow:auto}
canvas{background:#101216;border-radius:8px}
</style></head><body>
<h1>Minecraft Bot GUI <small id="conn"></small> <a href="#" id="viewer" style="color:#8ab">一人称視点(3007)</a> <a href="#" id="viewer3" style="color:#8ab">三人称視点(3008)</a></h1>
<div class="grid">
<div class="card"><h3>状態</h3><div id="state">読み込み中…</div>
HP <div class="bar"><div id="hp" style="background:#c33"></div></div>
空腹 <div class="bar"><div id="food" style="background:#c93"></div></div>
<div id="danger"></div><div id="time"></div></div>
<div class="card"><h3>地図（コストマップ/点群・数字=高さ差・紫枠=頭上天井）</h3><canvas id="map" width="396" height="396"></canvas>
<div style="font-size:12px">緑=葉 茶=原木 青=水 赤=溶岩/危険 灰=固体 黄=Bot 白=家 紫=ベッド 線=経路</div></div>
<div class="card"><h3>操作（スキル）</h3><div id="skills"></div>
<div>目標 <input id="gx" placeholder="x"><input id="gy" placeholder="y"><input id="gz" placeholder="z">
<button onclick="goto()">移動</button></div>
<button class="stop" onclick="stopAll()">緊急停止</button>
<div id="skillState"></div></div>
<div class="card"><h3>持ち物・装備</h3><pre id="inv"></pre><h3>近くの敵/動物</h3><pre id="ents"></pre></div>
<div class="card"><h3>1日の計画</h3><pre id="plan"></pre><h3>スキル成績</h3><pre id="stats"></pre></div>
<div class="card"><h3>自動カリキュラム（次の課題）</h3><pre id="curriculum"></pre><h3>スキルライブラリ / 教訓</h3><pre id="library"></pre></div>
<div class="card"><h3>ログ末尾</h3><pre id="log"></pre></div>
</div>
<script>
const token=new URLSearchParams(location.search).get('token')||'';
document.getElementById('viewer').href='http://'+location.hostname+':3007/';
const skills=${JSON.stringify(SKILLS)};
const sd=document.getElementById('skills');
for(const [name,label] of skills){const b=document.createElement('button');b.textContent=label;b.onclick=()=>runSkill(name);sd.appendChild(b);}
async function api(path,body){const r=await fetch(path+'?token='+encodeURIComponent(token),{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});return r.json();}
async function runSkill(name){const params=name==='hunt_sheep'?{count:3}:name==='hunt_food'?{count:2}:name==='gather_wood'?{count:16}:name==='gather_stone'?{count:24}:name==='mine_iron'?{count:24}:{};await api('/api/skill',{skill:name,params});}
async function goto(){await api('/api/skill',{skill:'goto',params:{x:+gx.value,y:+gy.value,z:+gz.value}});}
async function stopAll(){await api('/api/stop',{});}
function setText(id,t){const e=document.getElementById(id);if(e.textContent!==t)e.textContent=t;}
let refreshing=false;
async function refresh(){
 if(refreshing)return; refreshing=true;
 try{
  const d=await api('/api/state');
  if(!d.ok){setText('conn','接続なし（Bot退出中）');return;}
  setText('conn','接続中');
  const s=d.summary,o=d.observe;
  setText('state','座標 '+[s.position.x,s.position.y,s.position.z].map(v=>v.toFixed(1)).join(', ')+' / '+s.dimension+' / 時刻 '+s.timeOfDay+(s.night?'（夜）':'（昼）'));
  document.getElementById('hp').style.width=(s.health/20*100)+'%';
  document.getElementById('food').style.width=(s.food/20*100)+'%';
  setText('danger','危険度 '+s.danger.score+' ('+s.danger.level+') '+s.danger.reasons.join(', '));
  setText('time','夜まで '+s.time.secToNight+'秒 / 夜明けまで '+s.time.secToDawn+'秒 / 家まで '+s.time.homeDist+'m 帰宅目安 '+s.time.homeEtaSec+'秒');
  setText('inv',JSON.stringify({inventory:s.inventory,equipment:s.equipment,home:s.home,memory:s.memory},null,1));
  setText('ents','敵: '+JSON.stringify(s.hostiles)+'\\n獲物: '+JSON.stringify(s.prey));
  setText('plan','現在: '+s.currentPhase+'\\n'+JSON.stringify(s.dayPlan,null,1));
  setText('stats',JSON.stringify(s.skillStats,null,1));
  const cur=s.curriculum||{};
  setText('curriculum',(cur.next||[]).map((t,i)=>(i+1)+'. '+t.skill+' — '+t.reason+'\n   検証: '+t.verify).join('\n')||'なし');
  setText('library',JSON.stringify({library:s.skillLibrary||{},lessons:(cur.lessons||[])},null,1));
  setText('skillState',(s.skills||[]).map(k=>k.id+' '+k.name+' '+k.status+' '+Math.round((k.progress||0)*100)+'% '+(k.detail||'')+' '+(k.reason||'')).join('\\n'));
  setText('log',d.log||'');
  drawMap(o,s);
 }catch(e){setText('conn','エラー '+e.message);setText('state','取得エラー: '+e.message);}
 finally{refreshing=false;}
}
function drawMap(o,s){
 const c=document.getElementById('map'),x=c.getContext('2d');x.clearRect(0,0,396,396);
 const cells=(o.map&&o.map.cells)||[];const R=o.map?o.map.radius:16;const cell=396/(R*2+1);
 const px=o.position.x,pz=o.position.z;
 for(const cellObj of cells){
   const dx=cellObj.x-Math.floor(px)+R,dz=cellObj.z-Math.floor(pz)+R;
   let col='#2a2f26';
   const b=cellObj.below||'',f=cellObj.feet||'';
   if(b==='water'||f==='water')col='#2456a5';else if(b==='lava'||f==='lava')col='#c22';
   else if(f.endsWith('_leaves')||b.endsWith('_leaves'))col='#2e7d32';
   else if(f.endsWith('_log')||b.endsWith('_log'))col='#7a5230';
   else if(cellObj.cost>=100)col='#8a2f2f';else if(cellObj.cost>10)col='#6b5a2a';
   else if(b==='grass_block')col='#33502e';else if(b==='sand')col='#8a7f55';else if(b==='stone'||b==='cobblestone')col='#666';
   x.fillStyle=col;x.fillRect(dx*cell,dz*cell,cell-0.5,cell-0.5);
   const hd=cellObj.heightDiff;
   if(hd!==null&&hd!==undefined&&hd!==0){x.fillStyle=hd>0?'rgba(255,255,255,0.55)':'rgba(0,0,0,0.55)';x.font=Math.max(8,cell-2)+'px sans-serif';x.fillText((hd>0?'+':'')+hd,dx*cell+1,dz*cell+cell-2);}
   if(cellObj.ceiling){x.strokeStyle='#f0f';x.strokeRect(dx*cell+0.5,dz*cell+0.5,cell-1.5,cell-1.5);}
 }
 function dot(wx,wz,col,r){const dx=(wx-px+R+0.5)*cell,dz=(wz-pz+R+0.5)*cell;x.fillStyle=col;x.beginPath();x.arc(dx,dz,r,0,7);x.fill();}
 if(s.home)dot(s.home.x,s.home.z,'#fff',4);
 if(s.memory&&s.memory.bed)dot(s.memory.bed.x,s.memory.bed.z,'#c6c',4);
 for(const e of (o.entities||[])){if(e.position)dot(e.position.x,e.position.z,['sheep','pig','cow','chicken'].includes(e.name)?'#6f6':'#f44',3);}
 const plan=o.autopilot&&o.autopilot.plan;
 if(plan&&plan.waypoints){x.strokeStyle='#ff0';x.beginPath();plan.waypoints.forEach((w,i)=>{const dx=(w.x-px+R+0.5)*cell,dz=(w.z-pz+R+0.5)*cell;i?x.lineTo(dx,dz):x.moveTo(dx,dz);});x.stroke();}
 dot(px,pz,'#ffeb3b',5);
 const yaw=o.yaw||0;x.strokeStyle='#ffeb3b';x.beginPath();
 const cx=(R+0.5)*cell,cz=(R+0.5)*cell;
 x.moveTo(cx,cz);x.lineTo(cx-Math.sin(yaw)*18,cz+Math.cos(yaw)*18);x.stroke();
}
refresh();setInterval(refresh,2000);
</script></body></html>`;

function authed(req, url) {
  return url.searchParams.get('token') === guiToken ||
    req.headers['x-gui-token'] === guiToken;
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  if (!authed(req, url)) return send(401, 'text/plain; charset=utf-8', 'unauthorized: open with ?token=... (see gui.token on Linux PC)');
  try {
    if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', html);
    if (url.pathname === '/api/state') {
      const [summary, observe] = await Promise.all([agentReq('commanderSummary'), agentReq('observe')]);
      if (observe.result && observe.result.lidar) delete observe.result.lidar.points;
      if (summary.result && summary.result.lidar) delete summary.result.lidar.points;
      let log = '';
      try { log = fs.readFileSync(path.join(dir, 'agent.log'), 'utf8').split('\n').slice(-25).join('\n'); } catch (_) {}
      return send(200, 'application/json', JSON.stringify({ ok: true, summary: summary.result, observe: observe.result, log }));
    }
    if (url.pathname === '/api/skill' && req.method === 'POST') {
      let body = ''; req.on('data', d => body += d);
      req.on('end', async () => {
        try {
          const { skill, params } = JSON.parse(body || '{}');
          if (!SKILLS.some(([n]) => n === skill) && skill !== 'goto') return send(400, 'application/json', JSON.stringify({ ok: false, error: 'skill not allowed' }));
          const r = await agentReq('runSkill', { skill, params: params || {} });
          send(200, 'application/json', JSON.stringify(r));
        } catch (e) { send(500, 'application/json', JSON.stringify({ ok: false, error: String(e.message || e) })); }
      });
      return;
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      const r = await agentReq('stop');
      return send(200, 'application/json', JSON.stringify(r));
    }
    return send(404, 'text/plain', 'not found');
  } catch (e) {
    return send(500, 'application/json', JSON.stringify({ ok: false, error: String(e.message || e) }));
  }
});
server.listen(GUI_PORT, GUI_HOST, () => console.log('bot gui listening', GUI_HOST, GUI_PORT));
