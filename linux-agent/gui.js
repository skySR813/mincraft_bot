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
canvas{background:#101216;border-radius:8px;max-width:100%;height:auto}
.perception{grid-column:1/-1}.perc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:12px}
.perc-box{min-width:0}.perc-box h4{margin:4px 0 6px}.perc-meta{font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.perc-controls{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:6px 0 10px}.perc-controls label{display:inline-flex;gap:5px;align-items:center}
.legend{font-size:12px;color:#c8ced8;line-height:1.5}.target{color:#ff8ad8}.hazard{color:#ffb4b4}.ok{color:#b9f2c2}
</style></head><body>
<h1>Minecraft Bot GUI <small id="conn"></small> <a href="#" id="viewer" style="color:#8ab">一人称視点(3007)</a> <a href="#" id="viewer3" style="color:#8ab">三人称視点(3008)</a> <a href="#perception" style="color:#8ab">Bot認識環境</a> <a href="#" id="logpage" style="color:#8ab">ログ/ゲーム内チャット(3010)</a></h1>
<div class="grid">
<div class="card"><h3>状態</h3><div id="state">読み込み中…</div>
HP <div class="bar"><div id="hp" style="background:#c33"></div></div>
空腹 <div class="bar"><div id="food" style="background:#c93"></div></div>
<div id="danger"></div><div id="time"></div></div>
<div class="card"><h3>地図（コストマップ/点群・数字=高さ差・紫枠=頭上天井）</h3><canvas id="map" width="396" height="396"></canvas>
<div style="font-size:12px">緑=葉 茶=原木 青=水 赤=溶岩/危険 灰=固体 黄=Bot 白=家 紫=ベッド 線=経路</div></div>

<div class="card perception" id="perception"><h3>Bot認識環境（Botが見ている周囲）</h3>
<div class="perc-controls">
<label><input id="percPause" type="checkbox"> 一時停止</label>
<label><input id="percLabels" type="checkbox" checked> 敵・動物ラベル</label>
<label>3D表示半径 <select id="percRadius"><option value="4">4</option><option value="6" selected>6</option><option value="8">8</option></select></label>
<span id="percUpdated" class="perc-meta">読み込み中…</span>
</div>
<div id="percMeta" class="perc-meta"></div>
<div class="perc-grid">
<div class="perc-box"><h4>上面図：コストマップ・経路・目標・敵/動物</h4><canvas id="percTop" width="520" height="520"></canvas>
<div class="legend">黄=Botと向き　桃=掘削/目標　黄線=A*経路　赤=敵　緑=動物　紫=プレイヤー　青=水　橙赤=溶岩　数字=高さ差　紫枠=頭上天井　黒点=落差3以上、または走査範囲（Bot Y-12〜+3）内に立てる床なし</div></div>
<div class="perc-box"><h4>前方断面図：足元・体・頭上・天井</h4><canvas id="percSection" width="520" height="330"></canvas>
<div class="legend">横軸=Botの前方（右が前）　縦軸=Y　中央の黄枠=Bot（下=足元、上=頭）　桃枠=掘削対象　薄いブロック=左右1マスの断面</div></div>
<div class="perc-box"><h4>疑似3D：周囲ボクセル</h4><canvas id="percIso" width="520" height="390"></canvas>
<div class="legend">Bot周囲の非空気ブロックを等角投影。青=水、橙赤=溶岩、緑=葉、茶=原木、灰=固体、桃枠=掘削対象、黄=Bot位置</div></div>
<div class="perc-box"><h4>認識の詳細</h4>
<div id="percBody" class="perc-meta"></div>
<h4>目標・経路・掘削対象</h4><pre id="percGoal"></pre>
<h4>敵・動物・プレイヤー</h4><pre id="percEntities"></pre>
<h4>水・溶岩・落差・天井</h4><pre id="percHazards"></pre></div>
</div></div>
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
document.getElementById('viewer3').href='http://'+location.hostname+':3008/';
document.getElementById('logpage').href='http://'+location.hostname+':3010/?token='+encodeURIComponent(token);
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
  setText('curriculum',(cur.next||[]).map((t,i)=>(i+1)+'. '+t.skill+' — '+t.reason+'\\n   検証: '+t.verify).join('\\n')||'なし');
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

// ===== Bot perception display (differential: redraw only on new snapshot) =====
let percRefreshing=false,lastPercAt=0,lastPerc=null;
function percName(d,i){return d.names[i]||'unknown';}
function blockColor(name,kind){
 if(kind==='water'||name==='water'||name==='bubble_column')return '#2477d8';
 if(kind==='lava'||name==='lava')return '#e64b1f';
 if(kind==='leaves'||name.endsWith('_leaves'))return '#2e8b3a';
 if(kind==='log'||name.endsWith('_log')||name.endsWith('_wood'))return '#8a5a2b';
 if(kind==='unknown'||name==='unknown')return '#7a3cff';
 if(name.includes('grass'))return '#3f7a35';
 if(name.includes('sand'))return '#c2b280';
 if(name.includes('dirt')||name.includes('gravel'))return '#7b5a43';
 if(name.includes('copper'))return '#4fae9b';
 if(name.includes('tuff'))return '#6f7d72';
 if(name.includes('deepslate'))return '#3d4148';
 if(name.includes('stone')||name.includes('andesite')||name.includes('diorite')||name.includes('granite'))return '#777d84';
 if(name.includes('ore'))return '#a8894a';
 if(name.includes('chest')||name.includes('barrel'))return '#b07a2a';
 if(name.includes('bed'))return '#b04a7a';
 if(name.includes('door'))return '#9a6a35';
 return '#5d646d';
}
function shade(hex,f){
 const n=parseInt(hex.slice(1),16);let r=(n>>16)&255,g=(n>>8)&255,b=n&255;
 r=Math.max(0,Math.min(255,Math.round(r*f)));g=Math.max(0,Math.min(255,Math.round(g*f)));b=Math.max(0,Math.min(255,Math.round(b*f)));
 return 'rgb('+r+','+g+','+b+')';
}
function fmtPos(p){return p?[p.x,p.y,p.z].map(v=>Number(v).toFixed(1)).join(', '):'なし';}
function targetOf(d){
 if(d.chunk&&d.chunk.target)return {x:d.chunk.target.x+0.5,y:d.chunk.target.y,z:d.chunk.target.z+0.5,cell:d.chunk.target,label:'掘削対象'};
 if(d.plan&&d.plan.target)return {x:d.plan.target.x,y:d.plan.target.y,z:d.plan.target.z,cell:null,label:'経路目標'};
 if(d.goal&&d.goal.steerTarget)return {...d.goal.steerTarget,cell:null,label:'操舵目標'};
 return null;
}
function drawPercTop(d){
 const c=document.getElementById('percTop'),x=c.getContext('2d'),W=c.width,H=c.height;
 x.clearRect(0,0,W,H);x.fillStyle='#101216';x.fillRect(0,0,W,H);
 const R=d.radii.farMap||d.radii.map,cell=W/(R*2+1),px=d.position.x,pz=d.position.z;
 // Far tier (radius 32, step 2, low frequency) under the near tier.
 if(d.farColumns){ for(const col of d.farColumns){
  const dx=col[0],dz=col[1],hd=col[2],cost=col[3],name=(d.farNames&&d.farNames[col[4]])||'unknown';
  let colr=blockColor(name,null);
  if(name==='water'||name==='bubble_column')colr='#2477d8';
  if(name==='lava')colr='#e64b1f'; else if(cost>=100)colr='#5a2d2d'; else if(cost>=35)colr='#6a5524';
  const sx=(dx+R)*cell,sy=(dz+R)*cell;
  x.fillStyle=colr;x.globalAlpha=hd===null?0.25:0.55;x.fillRect(sx,sy,cell*2-0.5,cell*2-0.5);x.globalAlpha=1;
 } }
 for(const col of d.columns){
  const dx=col[0],dz=col[1],hd=col[2],cost=col[3],below=percName(d,col[4]),feet=percName(d,col[5]),head=percName(d,col[6]);
  let colr=blockColor(feet==='air'||feet==='cave_air'?below:feet,null);
  if(feet==='water'||below==='water'||feet==='bubble_column')colr='#2477d8';
  if(feet==='lava'||below==='lava')colr='#e64b1f';
  else if(cost>=100)colr='#7d2d2d';else if(cost>=35)colr='#8a6a24';
  const sx=(dx+R)*cell,sy=(dz+R)*cell;
  x.fillStyle=colr;x.globalAlpha=hd===null?0.35:0.88;x.fillRect(sx,sy,cell-0.5,cell-0.5);x.globalAlpha=1;
  if(hd===null||hd<=-3){x.fillStyle='#000';x.beginPath();x.arc(sx+cell/2,sy+cell/2,Math.max(2,cell/5),0,7);x.fill();}
  if(hd!==null&&hd!==0&&cell>=11){x.fillStyle=hd>0?'rgba(255,255,255,.75)':'rgba(0,0,0,.75)';x.font='9px sans-serif';x.fillText((hd>0?'+':'')+hd,sx+1,sy+cell-2);}
  if(col[8]){x.strokeStyle='#f0f';x.lineWidth=1.4;x.strokeRect(sx+0.7,sy+0.7,cell-1.9,cell-1.9);}
  if(head.endsWith('_leaves')){x.strokeStyle='rgba(80,255,120,.8)';x.strokeRect(sx+2,sy+2,cell-4.5,cell-4.5);}
 }
 const toPx=(wx,wz)=>[(wx-px+R+0.5)*cell,(wz-pz+R+0.5)*cell];
 if(d.plan&&d.plan.waypoints&&d.plan.waypoints.length){
  x.strokeStyle='#ffe600';x.lineWidth=2.4;x.beginPath();
  d.plan.waypoints.forEach((w,i)=>{const q=toPx(w.x,w.z);i?x.lineTo(q[0],q[1]):x.moveTo(q[0],q[1]);});x.stroke();
  x.fillStyle='#ffe600';for(const w of d.plan.waypoints){const q=toPx(w.x,w.z);x.beginPath();x.arc(q[0],q[1],2.2,0,7);x.fill();}
 }
 const labels=document.getElementById('percLabels').checked;
 for(const e of d.entities){
  if(Math.abs(e.position.x-px)>R+1||Math.abs(e.position.z-pz)>R+1)continue;
  const q=toPx(e.position.x,e.position.z);
  x.fillStyle=e.category==='hostile'?'#ff3b30':e.category==='prey'?'#43d17c':e.category==='player'?'#c77dff':e.category==='item'?'#ffd60a':'#ddd';
  x.beginPath();x.arc(q[0],q[1],e.threat?5:3.6,0,7);x.fill();
  if(e.threat){x.strokeStyle='#fff';x.lineWidth=1.4;x.stroke();}
  if(labels&&(e.category!=='other'||e.distance<16)){x.fillStyle='#fff';x.font='10px sans-serif';x.fillText(e.name+' '+e.distance+'m',q[0]+5,q[1]-4);}
 }
 const t=targetOf(d);
 if(t){const q=toPx(t.x,t.z);x.strokeStyle='#ff4fd8';x.lineWidth=2.6;x.strokeRect(q[0]-cell/2,q[1]-cell/2,cell,cell);x.fillStyle='#ff4fd8';x.font='bold 11px sans-serif';x.fillText(t.label,q[0]+cell/2+2,q[1]-cell/2);}
 const cx=W/2,cz=H/2;
 x.fillStyle='#ffeb3b';x.beginPath();x.arc(cx,cz,6,0,7);x.fill();x.strokeStyle='#111';x.stroke();
 x.strokeStyle='#ffeb3b';x.lineWidth=3;x.beginPath();x.moveTo(cx,cz);x.lineTo(cx+d.facing.x*24,cz+d.facing.z*24);x.stroke();
 x.fillStyle='#fff';x.font='11px sans-serif';x.fillText('北 -Z',8,15);x.fillText('遠距離半径 '+R+'（粗い走査）/ 近距離半径 '+d.radii.map,8,H-8);
}
function drawPercSection(d){
 const c=document.getElementById('percSection'),x=c.getContext('2d'),W=c.width,H=c.height;
 x.clearRect(0,0,W,H);x.fillStyle='#101216';x.fillRect(0,0,W,H);
 const fwdMin=-4,fwdMax=12,yMin=-6,yMax=7;
 const cell=Math.min(W/(fwdMax-fwdMin+1),H/(yMax-yMin+1));
 const ox=34,oy=H-24;
 const sx=f=>ox+(f-fwdMin)*cell,sy=dy=>oy-(dy-yMin+1)*cell;
 x.strokeStyle='rgba(255,255,255,.14)';x.lineWidth=1;
 for(let f=fwdMin;f<=fwdMax;f++){x.beginPath();x.moveTo(sx(f),sy(yMax));x.lineTo(sx(f),oy);x.stroke();}
 for(let dy=yMin;dy<=yMax;dy++){x.beginPath();x.moveTo(sx(fwdMin),sy(dy));x.lineTo(sx(fwdMax+1),sy(dy));x.stroke();}
 const fx=d.facing.x,fz=d.facing.z,rx=fz,rz=-fx;
 const sorted=[...d.blocks].sort((a,b)=>Math.abs(b[0]*rx+b[2]*rz)-Math.abs(a[0]*rx+a[2]*rz));
 for(const b of sorted){
  const forward=b[0]*fx+b[2]*fz,lateral=b[0]*rx+b[2]*rz;
  if(Math.abs(lateral)>1.6||forward<fwdMin-0.5||forward>fwdMax+0.5||b[1]<yMin||b[1]>yMax)continue;
  const name=percName(d,b[3]);
  x.globalAlpha=Math.abs(lateral)<=0.6?0.96:0.28;
  x.fillStyle=blockColor(name,b[4]);x.fillRect(sx(forward-0.5),sy(b[1]),cell-1,cell-1);
  x.globalAlpha=1;
 }
 const t=targetOf(d);
 if(t&&t.cell){
  const dx=t.cell.x-d.blockPosition.x,dz=t.cell.z-d.blockPosition.z,dy=t.cell.y-d.blockPosition.y;
  const forward=dx*fx+dz*fz,lateral=dx*rx+dz*rz;
  if(Math.abs(lateral)<=2&&forward>=fwdMin&&forward<=fwdMax&&dy>=yMin&&dy<=yMax){
   x.strokeStyle='#ff4fd8';x.lineWidth=2.6;x.strokeRect(sx(forward-0.5),sy(dy),cell-1,cell-1);
   x.fillStyle='#ff4fd8';x.font='bold 11px sans-serif';x.fillText('掘削対象 '+t.cell.block,sx(forward-0.5),sy(dy)-4);
  }
 }
 // Bot body: feet cell dy=0 and head cell dy=1.
 x.strokeStyle='#ffeb3b';x.lineWidth=2.6;x.strokeRect(sx(-0.32),sy(1),cell*0.64,cell*2-1);
 x.fillStyle='#ffeb3b';x.beginPath();x.arc(sx(0),sy(1)+cell*0.45,Math.max(3,cell*0.18),0,7);x.fill();
 x.fillStyle='#fff';x.font='11px sans-serif';
 x.fillText('後方',sx(fwdMin),H-7);x.fillText('前方 →',sx(fwdMax-1),H-7);
 x.fillText('Y+'+yMax,4,sy(yMax)+11);x.fillText('足元Y0',2,sy(0)+11);x.fillText('頭Y+1',4,sy(1)+11);
}
function drawPercIso(d){
 const c=document.getElementById('percIso'),x=c.getContext('2d'),W=c.width,H=c.height;
 x.clearRect(0,0,W,H);x.fillStyle='#101216';x.fillRect(0,0,W,H);
 const R=Number(document.getElementById('percRadius').value||6);
 const tw=Math.min(34,(W-30)/(R*2+2)),th=tw/2,vh=tw*0.72;
 const ox=W/2,oy=54+R*th;
 const blocks=d.blocks.filter(b=>Math.abs(b[0])<=R&&Math.abs(b[2])<=R&&b[1]>=-3&&b[1]<=4)
  .sort((a,b)=>(a[0]+a[2])-(b[0]+b[2])||a[1]-b[1]);
 const t=targetOf(d);
 for(const b of blocks){
  const dx=b[0],dy=b[1],dz=b[2],name=percName(d,b[3]);
  const cx=ox+(dx-dz)*tw/2,cy=oy+(dx+dz)*th/2-dy*vh;
  const base=blockColor(name,b[4]);
  const poly=(pts,fill)=>{x.fillStyle=fill;x.beginPath();pts.forEach((q,i)=>i?x.lineTo(q[0],q[1]):x.moveTo(q[0],q[1]));x.closePath();x.fill();x.strokeStyle='rgba(0,0,0,.28)';x.lineWidth=0.6;x.stroke();};
  poly([[cx,cy-th/2],[cx+tw/2,cy],[cx,cy+th/2],[cx-tw/2,cy]],shade(base,1.18));
  poly([[cx-tw/2,cy],[cx,cy+th/2],[cx,cy+th/2+vh],[cx-tw/2,cy+vh]],shade(base,0.72));
  poly([[cx+tw/2,cy],[cx,cy+th/2],[cx,cy+th/2+vh],[cx+tw/2,cy+vh]],shade(base,0.9));
  if(t&&t.cell&&t.cell.x-d.blockPosition.x===dx&&t.cell.y-d.blockPosition.y===dy&&t.cell.z-d.blockPosition.z===dz){
   x.strokeStyle='#ff4fd8';x.lineWidth=2.6;x.beginPath();x.moveTo(cx,cy-th/2);x.lineTo(cx+tw/2,cy);x.lineTo(cx,cy+th/2+vh);x.lineTo(cx-tw/2,cy+vh);x.closePath();x.stroke();
  }
 }
 const bx=ox,by=oy;
 x.fillStyle='#ffeb3b';x.beginPath();x.arc(bx,by-vh*1.25,6,0,7);x.fill();
 x.strokeStyle='#ffeb3b';x.lineWidth=3;x.beginPath();x.moveTo(bx,by-vh*1.05);x.lineTo(bx,by-vh*0.15);x.stroke();
 x.fillStyle='#fff';x.font='11px sans-serif';x.fillText('半径 '+R+' / Y-3〜+4 / ブロック '+blocks.length,8,16);
}
function renderPerception(d){
 const age=Math.max(0,Date.now()-d.generatedAt);
 setText('percUpdated','更新 '+new Date(d.generatedAt).toLocaleTimeString('ja-JP')+'（'+age+'ms前）');
 setText('percMeta','座標 '+fmtPos(d.position)+' / '+d.dimension+' / HP '+d.health+' / 空腹 '+d.food+' / 酸素 '+(d.oxygen??'不明')+
  ' / 認識半径: 近距離地図・コスト '+d.radii.map+'（高頻度）/ 遠距離地図 '+(d.radii.farMap||'-')+'（'+(d.radii.farStep||'-')+'マス粗い走査・'+((d.radii.farRefreshMs||5000)/1000)+'秒更新）/ 仮想LiDAR 近'+d.radii.lidar+'・遠'+(d.radii.lidarFar||'-')+'、3D格子 '+d.radii.localGrid+'、敵/動物 '+d.radii.entities+'、経路 '+d.radii.plan+' / 生成 '+(d.generateMs??'-')+'ms');
 setText('percBody','足の下: '+d.body.below+' / 足元: '+d.body.feet+' / 頭: '+d.body.head+' / 頭上: '+d.body.above+
  ' / 接地: '+(d.onGround?'はい':'いいえ')+' / 水中: '+(d.body.inWater?'はい':'いいえ')+
  ' / 向き yaw '+Number(d.yaw).toFixed(2)+' pitch '+Number(d.pitch).toFixed(2)+
  '\\n仮想LiDAR: '+JSON.stringify(d.lidar.summary)+'（取得 '+new Date(d.lidar.at).toLocaleTimeString('ja-JP')+'）'+
  '\\n近距離3Dブロック数: '+JSON.stringify(d.localCounts));
 const goal={status:d.goal.status,lastAction:d.goal.lastAction,runningSkill:d.goal.runningSkill,currentTask:d.goal.currentTask,
  steerTarget:d.goal.steerTarget,exploreTarget:d.goal.exploreTarget,replanCount:d.goal.replanCount,emergency:d.goal.emergency,
  plan:d.plan?{target:d.plan.target,length:d.plan.length,rawLength:d.plan.rawLength,avoidedHighCost:d.plan.avoidedHighCost,waypointCostSum:d.plan.waypointCostSum,at:d.plan.at?new Date(d.plan.at).toLocaleTimeString('ja-JP'):null,waypoints:d.plan.waypoints}:null,
  chunkDig:d.chunk,danger:d.danger};
 setText('percGoal',JSON.stringify(goal,null,1));
 setText('percEntities',d.entities.length?d.entities.map(e=>e.category+' '+e.name+(e.username?'('+e.username+')':'')+' '+e.distance+'m '+e.direction+' 高さ差'+e.heightDiff+(e.threat?' [脅威]':'')+' @ '+fmtPos(e.position)).join('\\n'):'半径64以内に認識なし');
 setText('percHazards',JSON.stringify(d.hazards,null,1));
 drawPercTop(d);drawPercSection(d);drawPercIso(d);
}
async function refreshPerception(force){
 if(percRefreshing||document.hidden)return;
 if(!force&&document.getElementById('percPause').checked)return;
 percRefreshing=true;
 try{
  const d=await api('/api/perception');
  if(!d.ok)throw new Error(d.error||'perception unavailable');
  if(force||d.perception.generatedAt!==lastPercAt){
   lastPercAt=d.perception.generatedAt;lastPerc=d.perception;renderPerception(lastPerc);
  }else{
   setText('percUpdated','更新 '+new Date(lastPercAt).toLocaleTimeString('ja-JP')+'（同じスナップショット）');
  }
 }catch(e){setText('percUpdated','認識環境の取得エラー: '+e.message+'（前回表示を保持）');}
 finally{percRefreshing=false;}
}
document.getElementById('percLabels').onchange=()=>{if(lastPerc)renderPerception(lastPerc);};
document.getElementById('percRadius').onchange=()=>{if(lastPerc)drawPercIso(lastPerc);};
document.getElementById('percPause').onchange=e=>{if(!e.target.checked)refreshPerception(true);};
refreshPerception(true);setInterval(()=>refreshPerception(false),1500);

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
      try { log = fs.readFileSync(path.join(dir, 'agent.log'), 'utf8').split('\\n').slice(-25).join('\\n'); } catch (_) {}
      return send(200, 'application/json', JSON.stringify({ ok: true, summary: summary.result, observe: observe.result, log }));
    }
    if (url.pathname === '/api/perception') {
      try {
        const r = await agentReq('perception');
        if (!r.ok) return send(503, 'application/json', JSON.stringify({ ok: false, error: r.error || 'perception unavailable' }));
        return send(200, 'application/json', JSON.stringify({ ok: true, perception: r.result }));
      } catch (e) {
        return send(503, 'application/json', JSON.stringify({ ok: false, error: String(e.message || e) }));
      }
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
