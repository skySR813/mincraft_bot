'use strict';
/*
 * Standalone prototype agent. It does not modify or load ~/mc-bot1/bot.js.
 * Run this instead of the old bot during a prototype test (same account cannot
 * be logged in twice). It exposes observations and direct controls as JSON lines.
 */
const net = require('net');
const fs = require('fs');
const mineflayer = require('mineflayer');
const { Vec3 } = require('vec3');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const cfg = {
  host: process.env.MC_HOST || '127.0.0.1',
  port: Number(process.env.MC_PORT || 25568),
  username: process.env.MC_USER || 'HelperBot',
  auth: process.env.MC_AUTH || 'offline',
  version: process.env.MC_VERSION || '1.21.4',
  bind: process.env.AGENT_BIND || '0.0.0.0',
  agentPort: Number(process.env.AGENT_PORT || 3210),
  token: process.env.AGENT_TOKEN || '',
  radius: Math.min(24, Math.max(4, Number(process.env.OBS_RADIUS || 16))),
  viewer: process.env.VIEWER !== '0',
  viewerPort: Number(process.env.VIEWER_PORT || 3007),
  viewerFirstPerson: process.env.VIEWER_FIRST_PERSON !== '0',
  viewerDistance: Number(process.env.VIEWER_DISTANCE || 4),
  idleOnly: process.env.MC_IDLE_ONLY === '1',
  idleEat: process.env.MC_IDLE_EAT === '1',
  idleEatAt: Number(process.env.MC_IDLE_EAT_AT || 15),
  idlePoppy: process.env.MC_IDLE_POPPY === '1',
  idlePoppyIntervalMs: Math.max(10000, Number(process.env.MC_IDLE_POPPY_INTERVAL_MS || 60000)),
  idleSleep: process.env.MC_IDLE_SLEEP === '1',
  idleSleepRetryMs: Math.max(30000, Number(process.env.MC_IDLE_SLEEP_RETRY_MS || 60000)),
  idleSleepRadius: Math.min(12, Math.max(4, Number(process.env.MC_IDLE_SLEEP_RADIUS || 8))),
};

const bot = mineflayer.createBot({
  host: cfg.host, port: cfg.port, username: cfg.username,
  auth: cfg.auth, version: cfg.version, viewDistance: 'tiny',
});

bot.loadPlugin(pathfinder);
let lastControlAt = 0;
let requestChain = Promise.resolve();
let controlTimer = null;
const clients = new Set();

function send(sock, obj) { sock.write(JSON.stringify(obj) + '\n'); }
function broadcast(obj) { for (const sock of clients) send(sock, obj); }
function blockName(pos) { return bot.blockAt(pos)?.name || 'unknown'; }
function isSolid(name) {
  return !['air', 'cave_air', 'void_air', 'water', 'lava', 'unknown'].includes(name) &&
    !name.endsWith('_leaves') && !['grass', 'short_grass', 'fern', 'snow', 'pink_petals'].includes(name);
}
function cellCost(feet, head, below) {
  if (below === 'lava' || feet === 'lava') return 100;
  if (!isSolid(below) && below !== 'water') return 90; // likely fall / no floor
  if (feet === 'water') return 35;
  if (isSolid(feet) || isSolid(head)) return 100;
  if (head.endsWith('_leaves')) return 70;
  if (feet.endsWith('_leaves')) return 45;
  if (feet.endsWith('_log') || head.endsWith('_log')) return 60;
  return 1;
}

// ===== Virtual LiDAR + costmap =====
let lidarCache={at:0,points:[],summary:null};
function classifyBlock(name){
  if(name.endsWith('_leaves')) return 'leaves';
  if(name.endsWith('_log')||name.endsWith('_wood')) return 'log';
  if(name==='water') return 'water';
  if(name==='lava') return 'lava';
  if(['air','cave_air','void_air','grass','short_grass','fern','snow','pink_petals','unknown'].includes(name)) return null;
  return 'solid';
}
function computeLidar(){
  const now=Date.now();
  if(now-lidarCache.at<500&&lidarCache.points.length) return lidarCache;
  const pos=bot.entity?.position; if(!pos) return lidarCache;
  const base=pos.floored(), points=[];
  for(let dz=-16;dz<=16;dz++) for(let dx=-16;dx<=16;dx++){
    if(dx*dx+dz*dz>256) continue;
    for(let dy=-2;dy<=3;dy++){
      const x=base.x+dx,y=base.y+dy,z=base.z+dz;
      const name=blockName(new Vec3(x,y,z)); const kind=classifyBlock(name);
      if(kind) points.push({x:x+0.5,y:y+0.5,z:z+0.5,kind,name});
    }
  }
  const yaw=bot.entity.yaw||0;
  const fx=-Math.sin(yaw), fz=Math.cos(yaw); // mineflayer forward
  let frontLeaf=999,frontObstacle=999,leftClear=0,rightClear=0,headLeaves=false;
  for(const pt of points){
    const dx=pt.x-pos.x,dz=pt.z-pos.z,dist=Math.hypot(dx,dz);
    const fwd=dx*fx+dz*fz, side=dx*fz-dz*fx;
    if(pt.y>pos.y+0.5&&pt.y<pos.y+2.5&&dist<2&&pt.kind==='leaves') headLeaves=true;
    if(fwd>0&&Math.abs(side)<2.5&&pt.y>pos.y-0.5&&pt.y<pos.y+2.5){
      if(pt.kind==='leaves') frontLeaf=Math.min(frontLeaf,dist);
      else frontObstacle=Math.min(frontObstacle,dist);
    }
    if(fwd>0&&fwd<8&&pt.y>pos.y-0.5&&pt.y<pos.y+2.5&&(pt.kind==='leaves'||pt.kind==='log')){
      if(side<0) leftClear++; else rightClear++;
    }
  }
  const summary={frontLeafDist:frontLeaf===999?null:+frontLeaf.toFixed(1),frontObstacleDist:frontObstacle===999?null:+frontObstacle.toFixed(1),
    leftLeafLog:leftClear,rightLeafLog:rightClear,clearerSide:leftClear<rightClear?'left':(rightClear<leftClear?'right':'either'),
    headLeaves,pointCount:points.length,
    counts:points.reduce((a,pt)=>(a[pt.kind]=(a[pt.kind]||0)+1,a),{})};
  lidarCache={at:now,points,summary};
  return lidarCache;
}

function observation() {
  const p = bot.entity?.position || new Vec3(0, 0, 0);
  const base = p.floored();
  const cells = [];
  for (let dz = -cfg.radius; dz <= cfg.radius; dz++) {
    for (let dx = -cfg.radius; dx <= cfg.radius; dx++) {
      const x = base.x + dx, z = base.z + dz;
      // Find a representative surface near the bot's height.
      const vc = voxelCell(x, z, base.y);
      if (vc) cells.push({ x, y: vc.y, z, below: vc.below, feet: vc.feet, head: vc.head, above: vc.above, ceiling: !!vc.ceiling, heightDiff: vc.y - base.y, cost: vc.cost });
      else cells.push({ x, y: base.y, z, below: 'air', feet: 'air', head: 'air', above: 'air', ceiling: false, heightDiff: null, cost: 100 });
    }
  }
  const entities = Object.values(bot.entities || {})
    .filter(e => e && e.position && e !== bot.entity)
    .map(e => ({
      id: e.id, name: e.name || e.username || 'unknown', type: e.type || null,
      username: e.username || null, health: e.health ?? null,
      position: { x: e.position.x, y: e.position.y, z: e.position.z },
      distance: e.position.distanceTo(p),
    }))
    .filter(e => e.distance <= 48)
    .sort((a, b) => a.distance - b.distance);
  return {
    type: 'observation', timestamp: Date.now(),
    position: { x: p.x, y: p.y, z: p.z },
    velocity: bot.entity?.velocity ? { x: bot.entity.velocity.x, y: bot.entity.velocity.y, z: bot.entity.velocity.z } : null,
    yaw: bot.entity?.yaw ?? null, pitch: bot.entity?.pitch ?? null,
    health: bot.health ?? null, food: bot.food ?? null, oxygen: bot.oxygenLevel ?? null,
    timeOfDay: bot.time?.timeOfDay ?? null, isSleeping: !!bot.isSleeping,
    dimension: bot.game?.dimension ?? null,
    equipment: { hand: bot.heldItem?.name ?? null, head: bot.inventory.slots[5]?.name ?? null, torso: bot.inventory.slots[6]?.name ?? null, legs: bot.inventory.slots[7]?.name ?? null, feet: bot.inventory.slots[8]?.name ?? null, offHand: bot.inventory.slots[45]?.name ?? null },
    onGround: !!bot.entity?.onGround,
    feetBlock: blockName(base), headBlock: blockName(base.offset(0, 1, 0)),
    inventory: bot.inventory.items().map(i => ({ name: i.name, count: i.count })),
    entities, autopilot: autopilotState(), lidar: computeLidar(), map: { radius: cfg.radius, center: { x: base.x, y: base.y, z: base.z }, cells },
  };
}

function throwIfCancelled(token){
  if(token&&token.cancelled) throw new Error('cancelled: '+(token.reason||'execution cancelled'));
}
function clearControls() {
  for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
    try { bot.setControlState(c, false); } catch (_) {}
  }
}


function itemCount(name) { return bot.inventory.items().filter(i=>i.name===name).reduce((a,i)=>a+i.count,0); }
function invSummary() { return bot.inventory.items().map(i=>({name:i.name,count:i.count})); }

const TOOL_TIER={netherite:6,diamond:5,iron:4,stone:3,golden:2,wooden:1};
async function equipToolFor(block){
  if(!block) return null;
  const mat=String(block.material||'');
  let kind=null;
  if(mat.includes('pickaxe')||/(stone|cobblestone|ore|obsidian|deepslate|andesite|diorite|granite|tuff|calcite|basalt|blackstone|netherrack|magma|terracotta|concrete|brick)/.test(block.name)) kind='pickaxe';
  else if(mat.includes('axe')||/(_log|_wood|_planks|_leaves|crafting_table|chest|door|fence|sign|barrel|bookshelf)/.test(block.name)) kind='axe';
  else if(mat.includes('shovel')||/(dirt|gravel|sand|grass_block|podzol|mycelium|snow|clay|soul)/.test(block.name)) kind='shovel';
  if(!kind) return null;
  const tools=bot.inventory.items().filter(i=>i.name.endsWith('_'+kind))
    .sort((a,b)=>(TOOL_TIER[b.name.split('_')[0]]||0)-(TOOL_TIER[a.name.split('_')[0]]||0));
  if(!tools.length) return null;
  if(bot.heldItem && bot.heldItem.name===tools[0].name) return tools[0].name;
  try{ await bot.equip(tools[0],'hand'); return tools[0].name; }catch(e){ console.log('equipToolFor fail',tools[0].name,String(e.message||e)); return null; }
}
const PROTECTED_BLOCKS=new Set(['chest','trapped_chest','ender_chest','barrel','bedrock','crafting_table','furnace','blast_furnace','smoker']);
function isProtectedBlock(block) {
  return !block || PROTECTED_BLOCKS.has(block.name) || block.name.endsWith('_planks') || block.name.endsWith('_bed') || block.name.endsWith('_door') || block.name.endsWith('shulker_box');
}
// 頭が突っかかって動けないとき: 上を見て、頭上(y+2)と周囲の葉(y+1)を壊す
async function clearHeadObstacles(reason='stuck',token=null) {
  throwIfCancelled(token);
  if(!bot.entity?.position) return [];
  const base=bot.entity.position.floored();
  try { await bot.lookAt(base.offset(0.5,2.5,0.5),true); } catch(_){}
  const targets=[];
  const offsets=[[0,2,0],[1,2,0],[-1,2,0],[0,2,1],[0,2,-1],[1,2,1],[1,2,-1],[-1,2,1],[-1,2,-1],
                 [1,1,0],[-1,1,0],[0,1,1],[0,1,-1]];
  for(const [dx,dy,dz] of offsets) {
    const pos=base.offset(dx,dy,dz);
    const block=bot.blockAt(pos);
    if(!block || block.boundingBox!=='block' || isProtectedBlock(block)) continue;
    if(dy===1 && !block.name.endsWith('_leaves')) continue; // 頭の高さは葉だけ(壁を壊さない)
    if(block.diggable===false) continue;
    targets.push(block);
  }
  const dug=[];
  for(const block of targets.slice(0,2)) {
    throwIfCancelled(token);
    try {
      console.log('clearHead',reason,'dig',block.name,block.position);
      await equipToolFor(block);
      await bot.lookAt(block.position.offset(0.5,0.5,0.5),true);
      await Promise.race([bot.dig(block),new Promise((_,rej)=>setTimeout(()=>rej(new Error('dig timeout')),10000))]);
      dug.push({name:block.name,x:block.position.x,y:block.position.y,z:block.position.z});
    } catch(e) { console.log('clearHead failed',block.name,block.position,String(e.message||e)); break; }
  }
  if(dug.length) console.log('clearHead dug',JSON.stringify(dug));
  return dug;
}
async function gotoPos(x,y,z,range=1,timeoutMs=45000,token=null) {
  throwIfCancelled(token);
  const movements=new Movements(bot);
  movements.canDig=false; movements.allowParkour=false; movements.allowSprinting=!cfg.idleOnly;
  movements.maxDropDown=3; movements.digCost=1000; movements.placeCost=cfg.idleOnly?1000:1;
  movements.liquidCost=50; movements.entityCost=10; movements.canOpenDoors=!cfg.idleOnly;
  for(const n of ['lava','fire','cobweb','sweet_berry_bush']) if(bot.registry.blocksByName[n]) movements.blocksToAvoid.add(bot.registry.blocksByName[n].id);
  for(const b of Object.values(bot.registry.blocksByName)) if(b.name.endsWith('_leaves')||b.name.endsWith('_log')) movements.blocksCantBreak.add(b.id);
  if(typeof autopilot!=='undefined' && autopilot.blacklist) movements.exclusionAreasStep.push((block)=>{ if(!block?.position) return 0; if(autopilot.blacklist.some(c=>Date.now()<c.until&&Math.abs(block.position.x-c.x)<=1&&Math.abs(block.position.z-c.z)<=1)) return 100; const dz=(autopilot.memory.dangerZones||[]).find(d=>Math.hypot(block.position.x-d.x,block.position.z-d.z)<=3); return dz?Math.min(35,10*(dz.count||1)):0; });
  movements.scaffoldingBlocks=cfg.idleOnly?[]:['dirt','cobblestone','spruce_planks','oak_planks'].map(n=>bot.registry.blocksByName[n]?.id).filter(x=>x!==undefined);
  bot.pathfinder.setMovements(movements);
  const goalPos=new Vec3(x,y,z);
  const deadline=Date.now()+timeoutMs;
  let lastError=null;
  for(let attempt=0;attempt<4;attempt++) {
    const remain=deadline-Date.now();
    if(remain<=0) break;
    let stuck=false;
    let lastPos=bot.entity.position.clone();
    let lastMoveAt=Date.now();
    const watcher=setInterval(()=>{
      if(token&&token.cancelled){ try{bot.pathfinder.stop();}catch(_){} return; }
      const p=bot.entity.position;
      if(Math.hypot(p.x-lastPos.x,p.z-lastPos.z)>0.35) { lastPos=p.clone(); lastMoveAt=Date.now(); return; }
      if(Date.now()-lastMoveAt>4000 && p.distanceTo(goalPos)>range+0.5) {
        stuck=true;
        try{bot.pathfinder.stop();}catch(_){}
      }
    },500);
    try {
      await Promise.race([
        bot.pathfinder.goto(new goals.GoalNear(x,y,z,range)),
        new Promise((_,rej)=>setTimeout(()=>{try{bot.pathfinder.stop()}catch(_){} rej(new Error('goto timeout'));},remain)),
      ]);
      clearInterval(watcher);
      throwIfCancelled(token);
      if(bot.entity.position.distanceTo(goalPos)>range+1.5) throw new Error('goto no progress: dist '+bot.entity.position.distanceTo(goalPos).toFixed(1)+' > range '+range);
      return {position:bot.entity.position};
    } catch(e) {
      clearInterval(watcher);
      throwIfCancelled(token);
      lastError=e;
      if(!stuck || cfg.idleOnly) throw e;
      console.log('goto stuck, clearing head obstacles at',bot.entity.position);
      clearControls();
      const dug=await clearHeadObstacles('goto-stuck',token);
      if(!dug.length) throw e;
    }
  }
  throw lastError || new Error('goto timeout');
}
async function pickupNearby(token=null) {
  for(let n=0;n<8;n++) {
    throwIfCancelled(token);
    const e=Object.values(bot.entities).filter(e=>e&&e.position&&e.name==='item'&&e.position.distanceTo(bot.entity.position)<20).sort((a,b)=>a.position.distanceTo(bot.entity.position)-b.position.distanceTo(bot.entity.position))[0];
    if(!e) break;
    try{await gotoPos(e.position.x,e.position.y,e.position.z,0,12000,token);}catch(e){throwIfCancelled(token);break;}
    await new Promise(r=>setTimeout(r,250));
  }
}
async function ensureTable(token=null) {
  throwIfCancelled(token);
  let table=bot.findBlock({matching:b=>b.name==='crafting_table',maxDistance:8});
  if(table) return table;
  if(itemCount('crafting_table')===0) {
    const planks=bot.inventory.items().find(i=>i.name.endsWith('_planks'));
    if(!planks || itemCount(planks.name)<4) throw new Error('need 4 planks for table');
    await craftItem('crafting_table',1,null,token);
  }
  const base=bot.entity.position.floored();
  for(const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,1,0],[-1,1,0],[0,1,1],[0,1,-1],[2,0,0],[-2,0,0]]) {
    const pos=base.offset(dx,dy,dz);
    if(['air','cave_air','short_grass','fern','large_fern','snow'].includes(blockName(pos))) {
      throwIfCancelled(token); await placeItemAt('crafting_table',pos.x,pos.y,pos.z);
      return bot.blockAt(pos);
    }
  }
  throw new Error('no place for crafting table');
}
async function craftItem(name,count=1,table=undefined,token=null) {
  throwIfCancelled(token);
  const item=bot.registry.itemsByName[name]; if(!item) throw new Error('unknown item '+name);
  if(table===undefined && name!=='crafting_table') {
    // 2x2で作れる物（板材・棒・松明等）は作業台なしで作る
    const noTable=bot.recipesFor(item.id,null,1,null).filter(r=>r.result && r.result.id===item.id);
    table = noTable.length ? null : await ensureTable(token);
  }
  let recipes=bot.recipesFor(item.id,null,1,table||null).filter(r=>r.result && r.result.id===item.id);
  if(!recipes.length) throw new Error('no recipe/materials for '+name);
  console.log('craft',name,'table',table?.position,'recipes',recipes.length,'before',itemCount(name));
  for(let i=0;i<count;i++) {
    for(let attempt=0;attempt<3;attempt++) {
      throwIfCancelled(token);
      const before=itemCount(name);
      if(table) await bot.lookAt(table.position.offset(0.5,0.5,0.5),true);
      await bot.craft(recipes[0],1,table||null);
      throwIfCancelled(token);
      await new Promise(r=>setTimeout(r,800));
      console.log('crafted',name,itemCount(name),'attempt',attempt);
      if(itemCount(name)>before) break;
      recipes=bot.recipesFor(item.id,null,1,table||null).filter(r=>r.result && r.result.id===item.id);
      if(!recipes.length) break;
    }
  }
  return {item:name,count:itemCount(name),inventory:invSummary()};
}
async function placeItemAt(name,x,y,z) {
  const pos=new Vec3(x,y,z); const existing=bot.blockAt(pos);
  if(existing && !['air','cave_air','water','short_grass','grass','fern','large_fern','snow','pink_petals'].includes(existing.name)) {
    if(existing.name===name) return {ok:true,already:true};
    throw new Error('occupied by '+existing.name);
  }
  const item=bot.inventory.items().find(i=>i.name===name); if(!item) throw new Error('missing '+name);
  await bot.equip(item,'hand');
  const dirs=[[0,1,0],[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,-1,0]];
  for(const d of dirs) {
    const ref=bot.blockAt(pos.offset(-d[0],-d[1],-d[2]));
    if(ref && ref.boundingBox==='block') {
      await bot.lookAt(pos.offset(0.5,0.5,0.5),true);
      await bot.placeBlock(ref,new Vec3(d[0],d[1],d[2]));
      return {ok:true,block:blockName(pos)};
    }
  }
  throw new Error('no reference block');
}


const TIER={leather:1,golden:2,chainmail:3,iron:4,diamond:5,netherite:6,wooden:1,stone:2};
function tierOf(name){ const m=name.split('_')[0]; return TIER[m]||0; }
async function equipBest() {
  const worn=[];
  for(const [suffix,dest] of [['_helmet','head'],['_chestplate','torso'],['_leggings','legs'],['_boots','feet']]) {
    const items=bot.inventory.items().filter(i=>i.name.endsWith(suffix)).sort((a,b)=>tierOf(b.name)-tierOf(a.name));
    if(items.length){ try{ await bot.equip(items[0],dest); worn.push(items[0].name);}catch(e){ console.log('equip fail',items[0].name,String(e.message||e)); } }
  }
  const shield=bot.inventory.items().find(i=>i.name==='shield');
  if(shield){ try{ await bot.equip(shield,'off-hand'); worn.push('shield'); }catch(_){} }
  const weapons=bot.inventory.items().filter(i=>i.name.endsWith('_sword')||i.name.endsWith('_axe')).sort((a,b)=>((b.name.endsWith('_sword')?10:0)+tierOf(b.name))-((a.name.endsWith('_sword')?10:0)+tierOf(a.name)));
  if(weapons.length){ try{ await bot.equip(weapons[0],'hand'); worn.push(weapons[0].name);}catch(_){} }
  return worn;
}
const COOKED_FOOD=['cooked_beef','cooked_porkchop','cooked_mutton','cooked_chicken','cooked_rabbit','baked_potato','bread','cooked_cod','cooked_salmon'];
async function eatBest() {
  if(bot.food>=20) return {ok:true,food:bot.food,note:'full'};
  const item=COOKED_FOOD.map(n=>bot.inventory.items().find(i=>i.name===n)).find(Boolean)
    || bot.inventory.items().find(i=>['apple','carrot','beetroot','sweet_berries'].includes(i.name))
    || ((bot.food<=8||bot.health<=10) ? bot.inventory.items().find(i=>['mutton','porkchop','beef','chicken','rabbit','cod','salmon'].includes(i.name)) : null); // raw only as last resort
  if(!item) return {ok:false,food:bot.food,error:'no food'};
  await bot.equip(item,'hand');
  await bot.consume();
  return {ok:true,ate:item.name,food:bot.food,health:bot.health};
}
async function eatIdleFood(force=false) {
  if(!cfg.idleOnly || !cfg.idleEat || bot.food===undefined || (!force && bot.food>cfg.idleEatAt) || bot.food>=20) {
    return {ok:false,food:bot.food,error:'idle eat not needed'};
  }
  const item=bot.inventory.items().find(i=>i.name==='baked_potato')
    || bot.inventory.items().find(i=>i.name==='golden_carrot');
  if(!item) return {ok:false,food:bot.food,error:'no idle food'};
  clearControls();
  try{bot.pathfinder.stop();}catch(_){}
  await bot.equip(item,'hand');
  await bot.consume();
  clearControls();
  try{bot.pathfinder.stop();}catch(_){}
  return {ok:true,ate:item.name,food:bot.food,health:bot.health};
}

function idleBlockCandidates(names, radius=16, minDy=-6, maxDy=8) {
  if(!bot.entity?.position) return [];
  const base=bot.entity.position.floored();
  const eye=bot.entity.position.offset(0,bot.entity.eyeHeight||1.62,0);
  const out=[];
  for(let dx=-radius;dx<=radius;dx++) for(let dz=-radius;dz<=radius;dz++) {
    if(dx*dx+dz*dz>radius*radius) continue;
    for(let dy=minDy;dy<=maxDy;dy++) {
      const pos=base.offset(dx,dy,dz);
      const block=bot.blockAt(pos);
      if(!block || !names.includes(block.name)) continue;
      const center=pos.offset(0.5,0.5,0.5);
      let properties=null;
      try{ properties=typeof block.getProperties==='function' ? block.getProperties() : (block._properties||null); }catch(_){}
      out.push({name:block.name,pos:{x:pos.x,y:pos.y,z:pos.z},center:{x:center.x,y:center.y,z:center.z},distance:eye.distanceTo(center),properties});
    }
  }
  return out.sort((a,b)=>a.distance-b.distance);
}
function idleChestCandidates() {
  const raw=idleBlockCandidates(['chest','trapped_chest','barrel']);
  const selected=[];
  for(const c of raw) {
    const type=c.properties?.type;
    const paired=selected.some(s=>{
      const st=s.properties?.type;
      return s.name===c.name && s.pos.y===c.pos.y && Math.abs(s.pos.x-c.pos.x)+Math.abs(s.pos.z-c.pos.z)===1 &&
        ((type==='left'&&st==='right')||(type==='right'&&st==='left'));
    });
    if(!paired) selected.push(c);
  }
  return selected;
}
function idleEyeDistanceToCenter(center) {
  const eye=bot.entity.position.offset(0,bot.entity.eyeHeight||1.62,0);
  return eye.distanceTo(new Vec3(center.x,center.y,center.z));
}
async function moveIntoIdleChestReach(candidate) {
  if(idleEyeDistanceToCenter(candidate.center)<=4.4) return false;
  if(candidate.distance>6) throw new Error('chest out of reach; not moving long distance');
  const targets=[];
  const offsets=[[2,0],[-2,0],[0,2],[0,-2],[2,2],[2,-2],[-2,2],[-2,-2],[3,0],[-3,0],[0,3],[0,-3]];
  for(const [dx,dz] of offsets) {
    const x=candidate.pos.x+dx, z=candidate.pos.z+dz;
    const cell=typeof voxelCell==='function' ? voxelCell(x,z,candidate.pos.y+1) : null;
    if(!cell?.standable || cell.water) continue;
    const target={x:x+0.5,y:cell.y,z:z+0.5};
    const eye=new Vec3(target.x,target.y+(bot.entity.eyeHeight||1.62),target.z);
    if(eye.distanceTo(new Vec3(candidate.center.x,candidate.center.y,candidate.center.z))>4.4) continue;
    targets.push({...target,dist:bot.entity.position.distanceTo(new Vec3(target.x,target.y,target.z))});
  }
  targets.sort((a,b)=>a.dist-b.dist);
  if(!targets.length) throw new Error('no standable position within chest reach');
  const t=targets[0];
  apAction('idle-poppy-move',`move within reach of chest ${candidate.pos.x},${candidate.pos.y},${candidate.pos.z}`);
  await gotoPos(t.x,t.y,t.z,0.35,20000);
  clearControls(); try{bot.pathfinder.stop();}catch(_){}
  if(idleEyeDistanceToCenter(candidate.center)>4.6) throw new Error('chest still out of reach after move');
  return true;
}
function findIdleLavaToss(lavas) {
  if(!bot.entity?.position || !lavas.length) return null;
  const eye=bot.entity.position.offset(0,bot.entity.eyeHeight||1.62,0);
  for(const lava of lavas.slice(0,24)) {
    const center=new Vec3(lava.center.x,lava.center.y,lava.center.z);
    const dx=center.x-eye.x, dz=center.z-eye.z;
    const horizontal=Math.hypot(dx,dz);
    if(horizontal<0.5 || horizontal>6) continue;
    const ux=dx/horizontal, uz=dz/horizontal;
    for(let pitchDeg=-15;pitchDeg<=75;pitchDeg+=2.5) {
      const pitch=pitchDeg*Math.PI/180;
      let x=eye.x, y=eye.y, z=eye.z;
      let vx=ux*Math.cos(pitch)*0.3, vy=Math.sin(pitch)*0.3+0.1, vz=uz*Math.cos(pitch)*0.3;
      let hit=false, blocked=false;
      for(let tick=0;tick<80;tick++) {
        x+=vx; y+=vy; z+=vz;
        if(x>=lava.pos.x+0.1 && x<=lava.pos.x+0.9 && y>=lava.pos.y+0.05 && y<=lava.pos.y+0.95 && z>=lava.pos.z+0.1 && z<=lava.pos.z+0.9) { hit=true; break; }
        const block=bot.blockAt(new Vec3(Math.floor(x),Math.floor(y),Math.floor(z)));
        if(block && block.name!=='lava' && block.boundingBox==='block') { blocked=true; break; }
        vy-=0.04; vx*=0.98; vy*=0.98; vz*=0.98;
        if(y<eye.y-8) break;
      }
      if(hit && !blocked) {
        const aim=eye.offset(ux*3,Math.tan(pitch)*3,uz*3);
        return {lava,pitchDeg,aim:{x:aim.x,y:aim.y,z:aim.z}};
      }
    }
  }
  return null;
}
async function processIdlePoppy() {
  if(!cfg.idleOnly || !cfg.idlePoppy) return {ok:false,error:'idle poppy disabled'};
  if(autopilot.idlePoppyBusy) return {ok:false,error:'idle poppy already running',last:autopilot.idlePoppyLast||null};
  autopilot.idlePoppyBusy=true;
  autopilot.lastIdlePoppyAt=Date.now();
  const startPosition=bot.entity?.position ? {x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z} : null;
  const inventoryPoppyBefore=itemCount('poppy');
  const checked=[];
  let selected=null, chestPoppyBefore=0, chestPoppyAfter=null, taken=0, moved=false;
  try {
    clearControls(); try{bot.pathfinder.stop();}catch(_){}
    const candidates=idleChestCandidates();
    if(!candidates.length) throw new Error('no nearby chest observed');
    for(const candidate of candidates.slice(0,12)) {
      if(candidate.distance>6) { checked.push({chest:candidate.pos,name:candidate.name,poppy:null,distance:Number(candidate.distance.toFixed(2)),error:'out of reach; not moving long distance'}); break; }
      let block=bot.blockAt(new Vec3(candidate.pos.x,candidate.pos.y,candidate.pos.z));
      if(!block || block.name!==candidate.name) continue;
      if(idleEyeDistanceToCenter(candidate.center)>4.4) {
        moved=await moveIntoIdleChestReach(candidate) || moved;
        block=bot.blockAt(new Vec3(candidate.pos.x,candidate.pos.y,candidate.pos.z));
        if(!block || block.name!==candidate.name) continue;
      }
      clearControls(); try{bot.pathfinder.stop();}catch(_){}
      await bot.lookAt(new Vec3(candidate.center.x,candidate.center.y,candidate.center.z),true);
      const chest=await bot.openChest(block);
      try {
        const poppyItems=chest.containerItems().filter(i=>i.name==='poppy');
        const count=poppyItems.reduce((a,i)=>a+i.count,0);
        checked.push({chest:candidate.pos,name:candidate.name,poppy:count,distance:Number(candidate.distance.toFixed(2))});
        if(count>0) {
          selected=candidate; chestPoppyBefore=count;
          const existingSpace=bot.inventory.items().filter(i=>i.name==='poppy').reduce((a,i)=>a+Math.max(0,64-i.count),0);
          const emptySlots=bot.inventory.emptySlotCount ? bot.inventory.emptySlotCount() : 0;
          let remaining=Math.min(count,existingSpace+emptySlots*64);
          if(remaining<=0) throw new Error('inventory full; poppy left in chest');
          for(const item of poppyItems) {
            if(remaining<=0) break;
            const take=Math.min(item.count,remaining);
            await chest.withdraw(item.type,null,take);
            taken+=take; remaining-=take;
          }
          chestPoppyAfter=chest.containerItems().filter(i=>i.name==='poppy').reduce((a,i)=>a+i.count,0);
          break;
        }
      } finally {
        try{chest.close();}catch(_){}
      }
    }
    await new Promise(r=>setTimeout(r,300));
    const inventoryPoppyAfterTake=itemCount('poppy');
    const lavas=idleBlockCandidates(['lava']);
    let discarded=0, tossPlan=null, discardReason=null;
    if(selected && taken>0) {
      tossPlan=findIdleLavaToss(lavas);
      if(tossPlan) {
        try {
          await bot.lookAt(new Vec3(tossPlan.aim.x,tossPlan.aim.y,tossPlan.aim.z),true);
          for(const stack of bot.inventory.items().filter(i=>i.name==='poppy')) await bot.tossStack(stack);
          await new Promise(r=>setTimeout(r,1500));
          discarded=Math.max(0,inventoryPoppyAfterTake-itemCount('poppy'));
          if(discarded<=0) discardReason='toss did not remove poppy from inventory';
        } catch(e) {
          discardReason='toss failed: '+String(e.message||e);
        }
      } else {
        discardReason=lavas.length ? 'lava not safely reachable by toss without extra movement' : 'no nearby lava observed';
      }
    }
    const result={
      ok:true,checked,
      selectedChest:selected?selected.pos:null,
      chestPoppyBefore:selected?chestPoppyBefore:0,
      chestPoppyAfter:selected?chestPoppyAfter:null,
      taken,moved,
      inventoryPoppyBefore,inventoryPoppyAfterTake,
      inventoryPoppyAfter:itemCount('poppy'),
      discarded,discardReason,
      lava:lavas.length?lavas[0].pos:null,
      lavaDistance:lavas.length?Number(lavas[0].distance.toFixed(2)):null,
      tossPitchDeg:tossPlan?tossPlan.pitchDeg:null,
      startPosition,
      position:bot.entity?.position?{x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z}:null,
      hp:bot.health,food:bot.food,checkedAt:new Date().toISOString()
    };
    autopilot.idlePoppyLast=result;
    console.log('idle-poppy',JSON.stringify(result));
    try{apEvent('idle-poppy',JSON.stringify(result));}catch(_){}
    return result;
  } catch(e) {
    const result={ok:false,error:String(e.message||e),checked,selectedChest:selected?selected.pos:null,chestPoppyBefore,chestPoppyAfter,taken,moved,inventoryPoppyBefore,inventoryPoppyAfter:itemCount('poppy'),discarded:0,startPosition,position:bot.entity?.position?{x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z}:null,hp:bot.health,food:bot.food,checkedAt:new Date().toISOString()};
    autopilot.idlePoppyLast=result;
    console.log('idle-poppy',JSON.stringify(result));
    try{apEvent('idle-poppy',JSON.stringify(result));}catch(_){}
    return result;
  } finally {
    autopilot.idlePoppyBusy=false;
    clearControls(); try{bot.pathfinder.stop();}catch(_){}
  }
}


function isIdleSleepTime() {
  const tod=bot.time?.timeOfDay;
  if(tod===undefined || tod===null) return false;
  const thunderstorm=bot.isRaining && (bot.thunderState>0);
  return thunderstorm || (tod>=12541 && tod<=23458);
}
function idleBedCandidates() {
  if(!bot.entity?.position) return [];
  const base=bot.entity.position.floored();
  const eye=bot.entity.position.offset(0,bot.entity.eyeHeight||1.62,0);
  const radius=cfg.idleSleepRadius;
  const raw=[];
  for(let dx=-radius;dx<=radius;dx++) for(let dz=-radius;dz<=radius;dz++) {
    if(dx*dx+dz*dz>radius*radius) continue;
    for(let dy=-3;dy<=3;dy++) {
      const pos=base.offset(dx,dy,dz);
      const block=bot.blockAt(pos);
      if(!block || !block.name.endsWith('_bed')) continue;
      let properties=null;
      try{ properties=typeof block.getProperties==='function' ? block.getProperties() : (block._properties||null); }catch(_){}
      const center=pos.offset(0.5,0.5,0.5);
      raw.push({name:block.name,pos:{x:pos.x,y:pos.y,z:pos.z},center:{x:center.x,y:center.y,z:center.z},distance:eye.distanceTo(center),properties});
    }
  }
  raw.sort((a,b)=>{
    const ah=a.properties?.part==='head'?0:1, bh=b.properties?.part==='head'?0:1;
    return ah-bh || a.distance-b.distance;
  });
  const selected=[];
  for(const c of raw) {
    const paired=selected.some(x=>x.name===c.name && x.pos.y===c.pos.y && Math.abs(x.pos.x-c.pos.x)+Math.abs(x.pos.z-c.pos.z)===1);
    if(!paired) selected.push(c);
  }
  return selected.sort((a,b)=>a.distance-b.distance);
}
async function moveIntoIdleBedReach(candidate) {
  if(idleEyeDistanceToCenter(candidate.center)<=4.4) return false;
  if(candidate.distance>cfg.idleSleepRadius) throw new Error('bed out of nearby range; not moving long distance');
  const targets=[];
  const offsets=[[2,0],[-2,0],[0,2],[0,-2],[2,2],[2,-2],[-2,2],[-2,-2],[3,0],[-3,0],[0,3],[0,-3],[1,0],[-1,0],[0,1],[0,-1]];
  for(const [dx,dz] of offsets) {
    const x=candidate.pos.x+dx, z=candidate.pos.z+dz;
    const cell=typeof voxelCell==='function' ? voxelCell(x,z,candidate.pos.y+1) : null;
    if(!cell?.standable || cell.water) continue;
    const target={x:x+0.5,y:cell.y,z:z+0.5};
    const eye=new Vec3(target.x,target.y+(bot.entity.eyeHeight||1.62),target.z);
    if(eye.distanceTo(new Vec3(candidate.center.x,candidate.center.y,candidate.center.z))>4.4) continue;
    targets.push({...target,dist:bot.entity.position.distanceTo(new Vec3(target.x,target.y,target.z))});
  }
  targets.sort((a,b)=>a.dist-b.dist);
  if(!targets.length) throw new Error('no standable position within bed reach');
  const t=targets[0];
  apAction('idle-sleep-move',`move within reach of bed ${candidate.pos.x},${candidate.pos.y},${candidate.pos.z}`);
  await gotoPos(t.x,t.y,t.z,0.35,20000);
  clearControls(); try{bot.pathfinder.stop();}catch(_){}
  if(idleEyeDistanceToCenter(candidate.center)>4.6) throw new Error('bed still out of reach after move');
  return true;
}
function recordIdleSleep(result) {
  autopilot.idleSleepLast=result;
  console.log('idle-sleep',JSON.stringify(result));
  try{apEvent('idle-sleep',JSON.stringify(result));}catch(_){}
  return result;
}
async function processIdleSleep(force=false) {
  if(!cfg.idleOnly || !cfg.idleSleep) return {ok:false,error:'idle sleep disabled'};
  if(bot.isSleeping) return {ok:true,sleeping:true,error:null};
  if(autopilot.idleSleepBusy) return {ok:false,error:'idle sleep already running',last:autopilot.idleSleepLast||null};
  if(!force && Date.now()-(autopilot.lastIdleSleepAt||0)<cfg.idleSleepRetryMs) return {ok:false,error:'idle sleep retry interval',last:autopilot.idleSleepLast||null};
  const startPosition=bot.entity?.position ? {x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z} : null;
  if(!isIdleSleepTime()) {
    return recordIdleSleep({ok:false,error:'not night',timeOfDay:bot.time?.timeOfDay??null,startPosition,position:startPosition,hp:bot.health,food:bot.food,checkedAt:new Date().toISOString()});
  }
  autopilot.idleSleepBusy=true;
  autopilot.lastIdleSleepAt=Date.now();
  autopilot.idleSleepReturnPosition=startPosition;
  const checked=[];
  try {
    autopilot.goal={type:'idle'}; autopilot.currentTaskId=null; autopilot.tasks=[]; autopilot.pathKey='';
    clearControls(); try{bot.pathfinder.stop();}catch(_){}
    const candidates=idleBedCandidates();
    if(!candidates.length) throw new Error('no nearby bed observed');
    let lastError=null;
    for(const candidate of candidates.slice(0,8)) {
      const occupied=candidate.properties?.occupied===true || candidate.properties?.occupied==='true';
      const entry={bed:candidate.pos,name:candidate.name,distance:Number(candidate.distance.toFixed(2)),occupied,properties:candidate.properties||null};
      checked.push(entry);
      if(occupied) { entry.error='bed occupied'; lastError=new Error('bed occupied'); continue; }
      try {
        const moved=await moveIntoIdleBedReach(candidate);
        entry.moved=moved;
        const block=bot.blockAt(new Vec3(candidate.pos.x,candidate.pos.y,candidate.pos.z));
        if(!block || !block.name.endsWith('_bed')) throw new Error('bed block disappeared');
        clearControls(); try{bot.pathfinder.stop();}catch(_){}
        await bot.sleep(block);
        const result={ok:true,sleeping:!!bot.isSleeping,bed:candidate.pos,name:candidate.name,distance:Number(candidate.distance.toFixed(2)),moved,checked,timeOfDay:bot.time?.timeOfDay??null,startPosition,position:bot.entity?.position?{x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z}:null,hp:bot.health,food:bot.food,checkedAt:new Date().toISOString()};
        apAction('idle-sleeping',`sleeping in bed ${candidate.pos.x},${candidate.pos.y},${candidate.pos.z}`);
        return recordIdleSleep(result);
      } catch(e) {
        entry.error=String(e.message||e);
        lastError=e;
        clearControls(); try{bot.pathfinder.stop();}catch(_){}
      }
    }
    throw lastError || new Error('no usable nearby bed');
  } catch(e) {
    const result={ok:false,error:String(e.message||e),checked,timeOfDay:bot.time?.timeOfDay??null,startPosition,position:bot.entity?.position?{x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z}:null,hp:bot.health,food:bot.food,checkedAt:new Date().toISOString()};
    apAction('idle-sleep-wait',result.error);
    return recordIdleSleep(result);
  } finally {
    autopilot.idleSleepBusy=false;
    clearControls(); try{bot.pathfinder.stop();}catch(_){}
  }
}
function handleIdleWake() {
  if(!cfg.idleOnly || !cfg.idleSleep) return;
  const pos=bot.entity?.position;
  const ret=autopilot.idleSleepReturnPosition;
  const result={ok:true,woke:true,timeOfDay:bot.time?.timeOfDay??null,position:pos?{x:pos.x,y:pos.y,z:pos.z}:null,returnPosition:ret||null,hp:bot.health,food:bot.food,checkedAt:new Date().toISOString()};
  recordIdleSleep(result);
  autopilot.lastIdleSleepAt=Date.now();
  autopilot.manualWakeUntil=Date.now()+600000;
  autopilot.lastIdlePoppyAt=0;
  if(!pos || !ret) return;
  const dist=Math.hypot(pos.x-ret.x,pos.z-ret.z);
  if(dist<=0.75) { autopilot.idleSleepReturnPosition=null; return; }
  if(dist>cfg.idleSleepRadius+2 || Math.abs(pos.y-ret.y)>3) {
    console.log('idle-sleep-return-skipped',JSON.stringify({reason:'return position too far or unsafe height',distance:dist,position:result.position,returnPosition:ret}));
    try{apEvent('idle-sleep-return-skipped',`distance ${dist.toFixed(2)}`);}catch(_){}
    autopilot.idleSleepReturnPosition=null;
    return;
  }
  autopilot.goal={type:'goto',x:ret.x,y:ret.y,z:ret.z,range:0.2,deadline:Date.now()+60000,returnAfterSleep:true,lastMoveAt:Date.now(),lastPos:pos.clone()};
  autopilot.currentTaskId=null; autopilot.tasks=[]; autopilot.pathKey='';
  apAction('idle-sleep-return',`return to ${ret.x},${ret.y},${ret.z}`);
}

// ===== Minecraft chat natural-language commands (everyone may instruct) =====
const chatReplyAt=new Map();
const pendingChatConfirm=new Map();
let chatReplyChain=Promise.resolve();
let lastChatReplyAt=0;
function chatLog(channel,username,message,extra={}) {
  const entry={time:new Date().toISOString(),channel,username,message,...extra};
  if(typeof autopilot!=='undefined') {
    autopilot.chatLast=entry;
    autopilot.chatHistory=[...(autopilot.chatHistory||[]),entry].slice(-30);
  }
  console.log('minecraft-chat',JSON.stringify(entry));
  return entry;
}
function chatReply(channel,username,message) {
  const text=String(message).slice(0,220);
  const key=[channel,username,text].join('\u0000');
  const now=Date.now();
  if(now-(chatReplyAt.get(key)||0)<10000) return Promise.resolve(false);
  chatReplyAt.set(key,now);
  chatReplyChain=chatReplyChain.then(async()=>{
    const wait=Math.max(0,1000-(Date.now()-lastChatReplyAt));
    if(wait) await new Promise(r=>setTimeout(r,wait));
    try {
      if(channel==='whisper') bot.whisper(username,text);
      else bot.chat(text);
      lastChatReplyAt=Date.now();
      console.log('minecraft-chat-reply',JSON.stringify({time:new Date().toISOString(),channel,username,message:text}));
      return true;
    } catch(e) {
      console.log('minecraft-chat-reply-failed',String(e.message||e));
      return false;
    }
  });
  return chatReplyChain;
}
function parseChatIntent(rawMessage,username,channel='chat') {
  const raw=String(rawMessage||'').trim();
  const lower=raw.toLowerCase();
  const compact=lower.replace(/[\s　]+/g,'').replace(/[。．.!！?？、,，]/g,'');
  const botNames=[bot.username,'HelperBot','ボット','bot'].filter(Boolean).map(x=>String(x).toLowerCase());
  const addressed=channel==='whisper' || botNames.some(n=>compact.includes(n.replace(/[\s　]+/g,'')));
  const requestLike=addressed || /(して|してください|ください|お願い|頼む|てほしい|なさい|しろ|来て|行って|待って|止まって|食べて|教えて|見せて|やめて|片付けて|捨てて|追いかけて|ついてきて|付いてきて)$/.test(compact) || /(して|ください|お願い|教えて|見せて|来て|行って|待って|止まって|食べて|やめて|片付けて|捨てて|追いかけて|ついてきて|付いてきて|掘って|壊して|使って|投げて|置いて|攻撃して|倒して|殺して|取って|出して|入れて|開けて|寝て|眠って)/.test(compact);
  const questionLike=/[?？]$/.test(raw) || /(教えて|見せて|何|どこ|どう|ですか|ますか|ある|いる|持って)/.test(compact);

  if(raw.startsWith('/')) return {intent:'dangerous',reason:'server-command',addressed,requestLike:true};
  if(raw.startsWith('!')) {
    const parts=raw.slice(1).trim().split(/\s+/).filter(Boolean);
    const cmd=(parts.shift()||'').toLowerCase();
    const known=['help','status','stop','eat','poppy','goto','come','follow','unfollow','inventory','sleep'];
    if(!known.includes(cmd)) return {intent:'unknown',command:cmd,addressed:true,requestLike:true};
    if(cmd==='goto') {
      const nums=parts.map(Number);
      if(nums.length!==3 || nums.some(n=>!Number.isFinite(n))) return {intent:'ambiguous',reason:'goto-coordinates',addressed:true,requestLike:true};
      return {intent:'goto',args:{x:nums[0],y:nums[1],z:nums[2]},addressed:true,requestLike:true,compat:true};
    }
    if(cmd==='follow') return {intent:'follow',args:{target:parts[0]||username},addressed:true,requestLike:true,compat:true};
    return {intent:cmd,args:{},addressed:true,requestLike:true,compat:true};
  }

  const yes=/^(はい|うん|お願い|お願いします|そうして|やって|ok|オーケー)$/.test(compact);
  if(yes && pendingChatConfirm.has(username)) {
    const pending=pendingChatConfirm.get(username);
    if(Date.now()<pending.expiresAt) return {...pending.parsed,confirmed:true,addressed:true,requestLike:true};
    pendingChatConfirm.delete(username);
  }

  const poppyIntent=/ポピー/.test(compact) && /(処理|片付|捨|取|回収|集め|チェスト)/.test(compact);
  const dangerous=
    /(掘って|掘り|採掘|壊して|破壊|設置して|ブロック置|置いてください|攻撃|倒して|殺して|エンダーパール.*(使|投げ)|テレポート|tpして|opください|サーバーコマンド|コマンド実行)/.test(compact) ||
    (/(捨てて|投げて|落として)/.test(compact) && !poppyIntent) ||
    (/チェスト/.test(compact) && /(取って|出して|入れて|開けて)/.test(compact) && !poppyIntent);
  if(dangerous && requestLike) return {intent:'dangerous',reason:'safety-limit',addressed,requestLike};
  if(poppyIntent && requestLike) return {intent:'poppy',args:{},addressed,requestLike};

  // Coordinates: x/y/z form or three numbers, only with movement wording.
  let coord=null;
  let m=lower.match(/x\s*=\s*(-?\d+(?:\.\d+)?)[\s,、]+y\s*=\s*(-?\d+(?:\.\d+)?)[\s,、]+z\s*=\s*(-?\d+(?:\.\d+)?)/);
  if(!m) m=lower.match(/(-?\d+(?:\.\d+)?)[\s,、\/]+(-?\d+(?:\.\d+)?)[\s,、\/]+(-?\d+(?:\.\d+)?)/);
  if(m) coord={x:Number(m[1]),y:Number(m[2]),z:Number(m[3])};
  if(coord && /(行って|移動|向かって|来て|進んで|goto)/.test(compact)) {
    if(![coord.x,coord.y,coord.z].every(Number.isFinite) || coord.y<-64 || coord.y>320) return {intent:'ambiguous',reason:'goto-coordinates',addressed,requestLike};
    return {intent:'goto',args:coord,addressed,requestLike};
  }
  if(coord && addressed) return {intent:'ambiguous',reason:'goto-confirm',args:coord,addressed,requestLike};

  if(/(追従やめて|追従をやめて|ついてこなくていい|付いてこなくていい|追いかけなくていい|フォローやめて)/.test(compact)) return {intent:'unfollow',args:{},addressed,requestLike:true};
  let followTarget=null;
  m=raw.match(/^(.+?)(?:に|へ)?(?:ついて行って|付いて行って|ついて行け|付いて行け)/) || raw.match(/^(.+?)を(?:追いかけて|追って)/);
  if(m) followTarget=m[1].replace(/^(ねえ|ねぇ|ちょっと|ボット|Bot|HelperBot)[、,\s]*/i,'').trim();
  if(/(ついてきて|付いてきて|私を追いかけて|僕を追いかけて|俺を追いかけて|フォローして)/.test(compact)) followTarget=username;
  if(followTarget) {
    if(/^(私|僕|俺|自分|わたし|ぼく)$/.test(followTarget)) followTarget=username;
    if(!/^[A-Za-z0-9_]{3,16}$/.test(followTarget)) return {intent:'ambiguous',reason:'follow-target',args:{target:followTarget},addressed,requestLike:true};
    return {intent:'follow',args:{target:followTarget},addressed,requestLike:true};
  }
  if(/(ベッドで寝|ベッド.*寝て|夜.*寝て|寝てください|寝てほしい|眠って|就寝して)/.test(compact) || compact==='寝て') return {intent:'sleep',args:{},addressed,requestLike:true};
  if(/(こっち来て|こっちへ来て|私のところへ来て|僕のところへ来て|俺のところへ来て|ここへ来て|ここに来て|来てください)/.test(compact)) return {intent:'come',args:{},addressed,requestLike:true};
  if(/(止まって|止まれ|ストップ|待機して|その場で待|待ってて|待っていて)/.test(compact) || compact==='待って') return {intent:'stop',args:{},addressed,requestLike:true};
  if(/(何ができる|使い方|ヘルプ|コマンド教えて|できること教えて)/.test(compact)) return {intent:'help',args:{},addressed,requestLike:true};
  if(/(持ち物|インベントリ|所持品|何持って|何を持って)/.test(compact) && (questionLike||requestLike)) return {intent:'inventory',args:{},addressed,requestLike:true};
  if(/(食べて|食事して|ご飯食べて|ごはん食べて|空腹だよ.*食|お腹空いた.*食)/.test(compact)) return {intent:'eat',args:{},addressed,requestLike:true};
  if(/(今どこ|どこにいる|状態教えて|状態は|ステータス|hpは|体力は|空腹は|お腹は|座標教えて|座標は)/i.test(compact) && (questionLike||requestLike)) return {intent:'status',args:{},addressed,requestLike:true};
  if(/ポピー/.test(compact) && (addressed||questionLike)) return {intent:'ambiguous',reason:'poppy-confirm',addressed,requestLike};
  if(addressed && requestLike) return {intent:'unknown',addressed,requestLike};
  return {intent:null,addressed,requestLike:false};
}
function chatStatusText() {
  const p=bot.entity?.position;
  const food=itemCount('baked_potato')+itemCount('golden_carrot');
  return `座標(${p?Math.round(p.x):'?'},${p?p.y:'?'},${p?Math.round(p.z):'?'}) HP${bot.health} 空腹${bot.food} 食料${food} ポピー${itemCount('poppy')}`;
}
function chatInventoryText() {
  const agg={};
  for(const i of bot.inventory.items()) agg[i.name]=(agg[i.name]||0)+i.count;
  const parts=Object.entries(agg).map(([n,c])=>`${n}×${c}`);
  return parts.length ? ('持ち物: '+parts.join('、')).slice(0,220) : '持ち物はありません';
}
function stopChatMovement() {
  autopilot.goal={type:'idle'}; autopilot.currentTaskId=null; autopilot.tasks=[];
  autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.pathKey='';
  clearControls(); try{bot.pathfinder.stop();}catch(_){}
  apAction('idle-only','standing still');
}
async function handleChatCommand(channel,username,message) {
  if(!cfg.idleOnly || username===bot.username) return;
  const parsed=parseChatIntent(message,username,channel);
  chatLog(channel,username,message,{intent:parsed.intent,args:parsed.args||null,reason:parsed.reason||null,addressed:!!parsed.addressed});
  if(!parsed.intent) return;
  if(parsed.intent==='ambiguous') {
    if(parsed.reason==='poppy-confirm') {
      pendingChatConfirm.set(username,{parsed:{intent:'poppy',args:{}},expiresAt:Date.now()+30000});
      await chatReply(channel,username,'ポピー処理をしますか？「はい」で実行します');
    } else if(parsed.reason==='goto-confirm') {
      pendingChatConfirm.set(username,{parsed:{intent:'goto',args:parsed.args},expiresAt:Date.now()+30000});
      await chatReply(channel,username,`座標(${parsed.args.x},${parsed.args.y},${parsed.args.z})へ移動しますか？「はい」で実行します`);
    } else if(parsed.reason==='follow-target') {
      await chatReply(channel,username,'追従するプレイヤー名を正確に教えてください');
    } else {
      await chatReply(channel,username,'指示が曖昧です。座標や内容をもう少し具体的に教えてください');
    }
    return;
  }
  if(bot.isSleeping && ['eat','poppy','goto','come','follow','sleep','stop','unfollow'].includes(parsed.intent)) {
    await chatReply(channel,username,'寝ています。朝まで待機します');
    return;
  }
  if(parsed.intent==='dangerous') { await chatReply(channel,username,'安全のため、その指示は実行できません'); return; }
  if(parsed.intent==='unknown') { await chatReply(channel,username,'その指示には対応できません。「何ができる？」で確認できます'); return; }
  try {
    switch(parsed.intent) {
      case 'help':
        await chatReply(channel,username,'自然言語で指示できます: 状態教えて / こっち来て / ついてきて / 止まって / ご飯食べて / ポピー処理して / ベッドで寝て / 持ち物教えて / x=-837 y=52 z=-513へ行って');
        return;
      case 'status': await chatReply(channel,username,chatStatusText()); return;
      case 'inventory': await chatReply(channel,username,chatInventoryText()); return;
      case 'stop':
      case 'unfollow':
        stopChatMovement();
        await chatReply(channel,username,parsed.intent==='unfollow'?'追従をやめて待機します':'止まって待機します');
        return;
      case 'eat': {
        if(bot.food>=20) { await chatReply(channel,username,'空腹は満タンです'); return; }
        if(autopilot.idleSleepBusy || autopilot.idlePoppyBusy || autopilot.idleEating || autopilot.chatActionBusy) { await chatReply(channel,username,'今は別の処理中です'); return; }
        autopilot.chatActionBusy=true; autopilot.idleEating=true; autopilot.lastIdleEatAt=Date.now();
        clearControls(); try{bot.pathfinder.stop();}catch(_){}
        try {
          const r=await eatIdleFood(true);
          await chatReply(channel,username,r.ok?`食べました。空腹${r.food}`:'食べられる食料がありません');
        } finally { autopilot.idleEating=false; autopilot.chatActionBusy=false; clearControls(); try{bot.pathfinder.stop();}catch(_){} }
        return;
      }
      case 'sleep': {
        if(bot.isSleeping) { await chatReply(channel,username,'もう寝ています'); return; }
        if(!isIdleSleepTime()) { await chatReply(channel,username,'昼間なので今は寝られません。夜になったら近くのベッドで寝ます'); return; }
        if(autopilot.idleSleepBusy || autopilot.idlePoppyBusy || autopilot.idleEating || autopilot.chatActionBusy) { await chatReply(channel,username,'今は別の処理中です'); return; }
        autopilot.manualWakeUntil=0;
        stopChatMovement();
        const r=await processIdleSleep(true);
        if(r.ok && r.sleeping) await chatReply(channel,username,'近くのベッドで寝ます');
        else await chatReply(channel,username,'寝られませんでした: '+String(r.error||'不明').slice(0,80));
        return;
      }
      case 'poppy': {
        if(autopilot.idlePoppyBusy) { await chatReply(channel,username,'ポピー処理中です'); return; }
        if(autopilot.idleEating || autopilot.chatActionBusy) { await chatReply(channel,username,'今は別の処理中です'); return; }
        stopChatMovement();
        const r=await processIdlePoppy();
        if(r.ok && r.taken>0) await chatReply(channel,username,`ポピーを${r.taken}個取り出し、${r.discarded>0?r.discarded+'個をマグマへ捨てました':'インベントリに入れました'}`);
        else if(r.ok) await chatReply(channel,username,'近くのチェストにポピーはありませんでした');
        else await chatReply(channel,username,'ポピー処理できませんでした: '+String(r.error||'不明').slice(0,80));
        return;
      }
      case 'goto':
      case 'come':
      case 'follow': {
        if(autopilot.idleSleepBusy || autopilot.idlePoppyBusy || autopilot.idleEating || autopilot.chatActionBusy) { await chatReply(channel,username,'今は別の処理中です。終わってから指示してください'); return; }
        autopilot.manualWakeUntil=Date.now()+300000;
        if(parsed.intent==='follow') {
          const target=parsed.args.target||username;
          autopilot.goal={type:'follow',username:target,notify:{channel,username},lostNotifiedAt:0};
          autopilot.currentTaskId=null; autopilot.tasks=[]; autopilot.pathKey='';
          await chatReply(channel,username,`${target}について行きます`);
          return;
        }
        let dest=null;
        if(parsed.intent==='come') {
          const entity=bot.players[username]?.entity;
          if(!entity?.position) { await chatReply(channel,username,'あなたの位置が見えません。近くで指示してください'); return; }
          dest={x:entity.position.x,y:entity.position.y,z:entity.position.z};
        } else dest=parsed.args;
        autopilot.goal={type:'goto',x:dest.x,y:dest.y,z:dest.z,range:parsed.intent==='come'?2:0.75,notify:{channel,username},deadline:Date.now()+300000,lastMoveAt:Date.now(),lastPos:bot.entity.position.clone()};
        autopilot.currentTaskId=null; autopilot.tasks=[]; autopilot.pathKey='';
        await chatReply(channel,username,`座標(${Math.round(dest.x)},${Math.round(dest.y)},${Math.round(dest.z)})へ移動します`);
        return;
      }
    }
  } catch(e) {
    console.log('minecraft-chat-command-failed',JSON.stringify({channel,username,message,intent:parsed.intent,error:String(e.message||e)}));
    await chatReply(channel,username,'実行できませんでした: '+String(e.message||e).slice(0,80));
  }
}

// モンスターと戦う: 接近・攻撃・横移動、低HPで退避して食事
async function fightTarget(req) {
  await equipBest();
  const deadline=Date.now()+(req.timeoutMs||90000);
  const retreatHp=req.retreatHp??8;
  let target=null;
  const findTarget=()=>{
    if(req.entityId && bot.entities[req.entityId]) return bot.entities[req.entityId];
    const names=req.names?new Set(req.names):null;
    return Object.values(bot.entities).filter(e=>e&&e.position&&e!==bot.entity&&(e.type==='mob'||e.type==='animal')&&(!names||names.has(e.name)))
      .sort((a,b)=>a.position.distanceTo(bot.entity.position)-b.position.distanceTo(bot.entity.position))[0]||null;
  };
  target=findTarget();
  if(!target) return {ok:false,error:'no target',health:bot.health,food:bot.food};
  const targetName=target.name, targetId=target.id;
  console.log('fight start',targetName,target.position,'hp',bot.health,'food',bot.food);
  let hits=0, lastAttack=0, strafeDir=1, lastStrafe=Date.now(), lastPos=bot.entity.position.clone(), lastPosAt=Date.now(), stuckCount=0, prevTargetPos=null, prevTargetAt=Date.now();
  while(Date.now()<deadline) {
    const e=bot.entities[targetId];
    if(!e || (e.health!==undefined && e.health<=0)) break;
    if(bot.health<=retreatHp) {
      clearControls();
      const away=bot.entity.position.clone().subtract(e.position).normalize().scale(10).add(bot.entity.position);
      try{ await gotoPos(away.x,bot.entity.position.y,away.z,1,8000);}catch(_){}
      const ate=await eatBest().catch(err=>({ok:false,error:String(err.message||err)}));
      console.log('fight retreat',JSON.stringify(ate));
      return {ok:false,retreated:true,target:targetName,hits,health:bot.health,food:bot.food,position:bot.entity.position};
    }
    const dist=e.position.distanceTo(bot.entity.position);
    const nowF=Date.now(); let vx=0,vz=0;
    if(prevTargetPos&&nowF>prevTargetAt){ const dt=(nowF-prevTargetAt)/1000; vx=(e.position.x-prevTargetPos.x)/dt; vz=(e.position.z-prevTargetPos.z)/dt; }
    prevTargetPos=e.position.clone(); prevTargetAt=nowF;
    const lead=Math.min(1.8,dist/5.5); // predict prey movement, cut ahead
    await bot.lookAt(e.position.offset(vx*lead,(e.height||1.8)*0.7,vz*lead),true);
    if(nowF-lastPosAt>=500){
      const moved=Math.hypot(bot.entity.position.x-lastPos.x,bot.entity.position.z-lastPos.z);
      if(moved<0.15&&dist>3.2){ stuckCount++; strafeDir*=-1; console.log('fight stuck',stuckCount,targetName,'dist',dist.toFixed(1));
        bot.setControlState('left',strafeDir>0); bot.setControlState('right',strafeDir<0); bot.setControlState('jump',true);
        clearHeadObstacles('fight-stuck').catch(()=>{});
      }
      lastPos=bot.entity.position.clone(); lastPosAt=nowF;
    }
    if(dist>3.2) {
      bot.setControlState('forward',true); bot.setControlState('sprint',dist>6);
      bot.setControlState('jump', bot.entity.onGround);
      await new Promise(r=>setTimeout(r,150));
    } else {
      bot.setControlState('forward',dist>2.2); bot.setControlState('sprint',false);
      if(Date.now()-lastStrafe>700){ strafeDir*=-1; lastStrafe=Date.now(); }
      bot.setControlState('left',strafeDir>0); bot.setControlState('right',strafeDir<0);
      if(Date.now()-lastAttack>=620) {
        if(bot.entity.onGround && Math.random()<0.5) bot.setControlState('jump',true);
        bot.attack(e); hits++; lastAttack=Date.now();
        console.log('fight hit',hits,targetName,'dist',dist.toFixed(2),'botHp',bot.health);
      }
      await new Promise(r=>setTimeout(r,120));
      bot.setControlState('jump',false);
    }
  }
  clearControls();
  const still=bot.entities[targetId];
  const killed=!still || (still.health!==undefined && still.health<=0);
  if(killed) { await new Promise(r=>setTimeout(r,600)); await pickupNearby().catch(()=>{}); }
  console.log('fight end',targetName,'killed',killed,'hits',hits,'hp',bot.health,'food',bot.food);
  return {ok:killed,killed,target:targetName,hits,health:bot.health,food:bot.food,position:bot.entity.position,inventory:invSummary()};
}


// バケツ汲み/注ぎ: use_item の rotation は (pitch, yaw) の順。
// mineflayer activateItem は x=yaw,y=pitch で送るため液体レイキャストがずれる疑いがある。
// 正しい順で use_item を直接送り、失敗時は activateItem / block_place を試す。
async function useBucketAt(req) {
  const want = req.item || 'bucket';
  const item = bot.inventory.items().find(i => i.name === want);
  if (!item) throw new Error('missing ' + want);
  await bot.equip(item, 'hand');
  const pos = new Vec3(req.x, req.y, req.z);
  const target = pos.offset(0.5, req.cursorY ?? 0.4, 0.5);
  await bot.lookAt(target, true);
  await new Promise(r => setTimeout(r, 350));
  const before = invSummary();
  const methods = [];
  const sendUseItem = () => {
    const yawDeg = (180 - bot.entity.yaw * 180 / Math.PI);
    const pitchDeg = (-bot.entity.pitch * 180 / Math.PI);
    bot._client.write('use_item', {
      hand: 0,
      sequence: bot._nextSequence ? bot._nextSequence() : 1,
      rotation: { x: pitchDeg, y: yawDeg },
    });
  };
  const sendUseItemYawPitch = () => {
    const yawDeg = (180 - bot.entity.yaw * 180 / Math.PI);
    const pitchDeg = (-bot.entity.pitch * 180 / Math.PI);
    bot._client.write('use_item', { hand: 0, sequence: bot._nextSequence ? bot._nextSequence() : 1, rotation: { x: yawDeg, y: pitchDeg } });
  };
  const bp = (direction, cy, inside) => () => bot._client.write('block_place', {
    location: pos, direction, hand: 0, cursorX: 0.5, cursorY: cy, cursorZ: 0.5,
    insideBlock: inside, sequence: bot._nextSequence ? bot._nextSequence() : 1, worldBorderHit: false,
  });
  const tries = [
    ['use_item(pitch,yaw)', sendUseItem],
    ['use_item(yaw,pitch)', sendUseItemYawPitch],
    ['activateItem', () => bot.activateItem()],
    ['block_place d1', bp(1, 0.9, true)],
    ['block_place d0', bp(0, 0.1, true)],
    ['block_place d2', bp(2, 0.5, false)],
    ['block_place d3', bp(3, 0.5, false)],
    ['block_place d4', bp(4, 0.5, false)],
    ['block_place d5', bp(5, 0.5, false)],
    ['activateBlock', async () => { const b = bot.blockAt(pos); if (b) await bot.activateBlock(b); }],
    ['use_item retry', sendUseItem],
  ];
  for (const [name, fn] of tries) {
    try { fn(); } catch (e) { methods.push({ name, error: String(e.message || e) }); continue; }
    bot.swingArm('right');
    await new Promise(r => setTimeout(r, 900));
    const now = invSummary();
    const changed = JSON.stringify(now) !== JSON.stringify(before);
    methods.push({ name, changed, inventory: now });
    console.log('useBucket', name, 'changed', changed, JSON.stringify(now));
    if (changed) break;
    // 視線を合わせ直す
    await bot.lookAt(target, true);
    await new Promise(r => setTimeout(r, 250));
  }
  const cur = bot.blockAtCursor(6); return { ok: true, block: blockName(pos), methods, inventory: invSummary(), position: bot.entity.position, yaw: bot.entity.yaw, pitch: bot.entity.pitch, held: bot.heldItem && bot.heldItem.name, cursor: cur && { name: cur.name, position: cur.position } };
}

// ===== Continuous autopilot (100ms tick, smooth steering) =====
const HOSTILES=new Set(['zombie','zombie_villager','husk','drowned','skeleton','stray','wither_skeleton','creeper','spider','cave_spider','pillager','vindicator','evoker','ravager','witch','slime','magma_cube','phantom','hoglin','piglin_brute','blaze','ghast','silverfish','endermite','guardian','elder_guardian','shulker','vex','warden']);
const RANGED_HOSTILES=new Set(['skeleton','stray','pillager','witch','blaze','ghast','phantom','guardian','elder_guardian','shulker','evoker']);
function hasLineOfSight(e){
  if(!bot.entity?.position||!e?.position) return false;
  const a=bot.entity.position.offset(0,1.62,0);
  const b=e.position.offset(0,Math.max(0.8,(e.height||1.8)*0.8),0);
  const dist=a.distanceTo(b), steps=Math.max(4,Math.ceil(dist/0.35));
  for(let i=1;i<steps;i++){
    const t=i/steps;
    const pos=new Vec3(a.x+(b.x-a.x)*t,a.y+(b.y-a.y)*t,a.z+(b.z-a.z)*t).floored();
    const block=bot.blockAt(pos);
    if(block&&block.boundingBox==='block') return false;
  }
  return true;
}
function isThreat(e){
  if(!e?.position||!bot.entity?.position||!HOSTILES.has(e.name)) return false;
  const p=bot.entity.position;
  const horizontal=Math.hypot(e.position.x-p.x,e.position.z-p.z);
  const dy=Math.abs(e.position.y-p.y);
  const dist=e.position.distanceTo(p);
  if(RANGED_HOSTILES.has(e.name)) return dist<=16&&dy<=8&&hasLineOfSight(e);
  return dist<=12&&dy<=3.5&&(horizontal<=3||hasLineOfSight(e));
}
function nearestThreat(){ return nearestEntity(e=>isThreat(e)); }
const autopilot={
  goal:{type:'idle'}, home:null, bed:null, status:'idle', lastAction:'init', lastActionAt:Date.now(),
  manualBusy:0, ticking:false, pathKey:'', pathIssuedAt:0, replanCount:0,
  lastPos:null, lastMoveAt:Date.now(), history:[], exploreAngle:0, exploreTarget:null, exploreUntil:0,
  lastAttackAt:0, lastEatAt:0, lastSleepAt:0, strafeUntil:0, strafeDir:1, equippedForHunt:false, lastDigAt:0,
  stillSamples:0, moveSamples:0, events:[], tasks:[], nextTaskId:1, currentTaskId:null,
  reflexUntil:0, reflexBusy:false, skills:[], nextSkillId:1, spawnedAt:0, lastIdlePoppyAt:0, idlePoppyBusy:false, idlePoppyLast:null, lastIdleSleepAt:0, idleSleepBusy:false, idleSleepLast:null, idleSleepReturnPosition:null, manualWakeUntil:0, chatActionBusy:false, chatLast:null, chatHistory:[], memory:{chest:null,bed:null,gate:null,sheepSpots:[],dangerZones:[],storage:null}, lastHp:null, lastGoalDist:null, dayPlan:null, lastDangerInterruptAt:0, lastProgressAt:Date.now(), escalation:0, blacklist:[], lastPlanAt:0, smoothYaw:null, taskStartedAt:0, steerTarget:null,
};
function autopilotState(){
  return {goal:autopilot.goal,home:autopilot.home,bed:autopilot.bed,status:autopilot.status,
    lastAction:autopilot.lastAction,lastActionAt:autopilot.lastActionAt,manualBusy:autopilot.manualBusy,
    replanCount:autopilot.replanCount,stillSamples:autopilot.stillSamples,moveSamples:autopilot.moveSamples,
    events:autopilot.events.slice(-20),tasks:autopilot.tasks,currentTaskId:autopilot.currentTaskId,idlePoppyLast:autopilot.idlePoppyLast||null,idleSleepLast:autopilot.idleSleepLast||null,idleSleepReturnPosition:autopilot.idleSleepReturnPosition||null,chatLast:autopilot.chatLast||null,chatHistory:(autopilot.chatHistory||[]).slice(-10),
    escalation:autopilot.escalation,blacklist:autopilot.blacklist,emergency:autopilot.emergency||null,execution:(typeof executionStatus==='function'?executionStatus():null), plan:autopilot.plan||null, skills:autopilot.skills.slice(-10), memory:autopilot.memory, intervention:interventionStatus()};
}
function apAction(status,action){
  if(autopilot.status!==status || autopilot.lastAction!==action){
    console.log('autopilot',status,action,'pos',bot.entity?.position,'hp',bot.health,'food',bot.food,'time',bot.time?.timeOfDay);
  }
  autopilot.status=status; autopilot.lastAction=action; autopilot.lastActionAt=Date.now();
}

// ===== Priority 1-3: emergency control, unified execution units, conditional retry =====
const SAFE_SKILLS=new Set(['go_home','sleep','eat']);
const SAFE_TASK_TYPES=new Set(['home','sleep','eat','idle']);
const RECOVERY_SKILLS=new Set(['hunt_food','gather_wood','gather_stone','craft_tools','eat','sleep','go_home']);
function isSafeSkill(name){ return SAFE_SKILLS.has(name); }
function isSafeTask(task){ return !!task&&(SAFE_TASK_TYPES.has(task.type)||isSafeSkill(task.skillName)); }
function isSafeGoal(goal){ return !goal||['idle','home','sleep','eat'].includes(goal.type); }
function executionKeyForTask(task){
  if(!task) return 'unknown';
  if(task.skillName) return task.skillName;
  if(task.type==='home') return 'go_home';
  if(task.type==='hunt') return (task.params?.names||[]).includes('sheep')&&(task.params?.names||[]).length===1?'hunt_sheep':'hunt_food';
  return task.type||'unknown';
}
function predictedDurationSec(name,type,params={}){
  const ti=(typeof timeInfo==='function')?timeInfo():{homeEtaSec:null,secToDawn:300};
  const homeEta=ti.homeEtaSec||120;
  const table={go_home:homeEta+30,sleep:Math.max(60,ti.secToDawn||300),eat:30,hunt_sheep:210,hunt_food:180,gather_wood:150,gather_stone:180,craft_tools:210,make_bed:90,deposit_chest:90,mine_iron:240,build_gate:120,enter_nether:180,goto:120,hunt:180,home:homeEta+30,follow:180,skill:180};
  return table[name]||table[type]||180;
}
function defaultTimeoutMs(name,type,params={}){
  if(params.timeoutMs) return params.timeoutMs;
  const pred=predictedDurationSec(name,type,params);
  if(name==='sleep'||type==='sleep') return Math.max(180000,pred*1000+120000);
  if(name==='go_home'||type==='home') return Math.max(120000,pred*2000);
  return Math.min(360000,Math.max(90000,pred*1500));
}
function executionStartSnapshot(){
  let ti=null,dg=null;
  try{ ti=timeInfo(); }catch(_){}
  try{ dg=dangerInfo(); }catch(_){}
  const p=bot.entity?.position;
  return {t:Date.now(),position:p?{x:Math.round(p.x*10)/10,y:Math.round(p.y*10)/10,z:Math.round(p.z*10)/10}:null,
    hp:bot.health??null,food:bot.food??null,timeOfDay:bot.time?.timeOfDay??null,night:!!ti?.night,
    secToNight:ti?.secToNight??null,homeDist:ti?.homeDist??null,homeEtaSec:ti?.homeEtaSec??null,
    dangerScore:dg?.score??null,dangerReasons:dg?.reasons||[],hostile:dg?.hostile||null};
}
function ensureRetryState(){
  autopilot.memory.retry=autopilot.memory.retry||{cooldowns:{},history:[]};
  autopilot.memory.retry.cooldowns=autopilot.memory.retry.cooldowns||{};
  autopilot.memory.retry.history=autopilot.memory.retry.history||[];
  autopilot.memory.avoidSectors=autopilot.memory.avoidSectors||[];
  return autopilot.memory.retry;
}
function classifyFailureReason(reason,skillName=''){
  const r=String(reason||'').toLowerCase();
  if(/night|sunset|head-home|return deadline|shelter|dawn/.test(r)) return 'night';
  if(/hostile|flee|danger|enemy|creeper|zombie|skeleton|spider/.test(r)) return 'hostile';
  if(/hp-critical|food-critical/.test(r)) return 'critical';
  if(/home-distance|stagnation/.test(r)) return 'hostile';
  if(/missing|need .*wool|need .*planks|no recipe|materials|obsidian|flint|deferred safety/.test(r)) return 'material';
  if(/unreachable|no .*reachable|no open|no sheep|no prey|not visible|no .*found|no place|occupied/.test(r)) return 'unreachable';
  if(/stuck|loop|blacklist|escalation|same-area|stagnat/.test(r)) return 'stuck';
  if(/timeout|timed out|deadline|paused-expired|deferred-expired/.test(r)) return 'timeout';
  if(/cancelled|preempted|discarded|stopped/.test(r)) return 'cancelled';
  return 'generic';
}
function retryPlanForFailure(skillName,reason,params={},opts={}){
  const now=opts.now||Date.now();
  const failures=Math.max(1,opts.failures||1);
  const cls=classifyFailureReason(reason,skillName);
  const prev={...(params||{})};
  const next={...prev};
  let fallback='go_home', baseCooldownMs=60000;
  if(cls==='material'){
    baseCooldownMs=60000;
    if(/cobble|stone|furnace/.test(String(reason).toLowerCase())) fallback='gather_stone';
    else if(/wool|sheep/.test(String(reason).toLowerCase())) fallback='hunt_sheep';
    else if(/obsidian|flint/.test(String(reason).toLowerCase())) fallback='mine_iron';
    else fallback='gather_wood';
    if(next.count) next.count=Math.max(1,Math.ceil(next.count/2));
  } else if(cls==='unreachable'){
    baseCooldownMs=120000; fallback=skillName==='hunt_sheep'?'gather_wood':'go_home';
    next.searchRadius=Math.max(16,Math.floor((prev.searchRadius||32)/2));
    next.maxDistance=Math.max(12,Math.floor((prev.maxDistance||32)/2));
    if(next.count) next.count=Math.max(1,Math.ceil(next.count/2));
    next.alternateTarget=true; next.nearHomeOnly=true;
  } else if(cls==='hostile'){
    baseCooldownMs=300000; fallback='go_home'; next.nearHomeOnly=true;
    next.searchRadius=Math.min(prev.searchRadius||32,24);
  } else if(cls==='night'){
    fallback='sleep';
    const sec=opts.night?((opts.secToDawn||550)+60):((opts.secToNight||0)+550+60);
    baseCooldownMs=Math.max(60000,sec*1000);
    next.nearHomeOnly=true;
  } else if(cls==='stuck'){
    baseCooldownMs=120000; fallback='go_home'; next.alternateRoute=true; next.nearHomeOnly=true;
    next.searchRadius=Math.max(16,Math.floor((prev.searchRadius||32)/2));
  } else if(cls==='timeout'){
    baseCooldownMs=120000; fallback='go_home';
    if(next.count) next.count=Math.max(1,Math.ceil(next.count/2));
    next.searchRadius=Math.max(16,Math.floor((prev.searchRadius||32)/2));
    next.maxDistance=Math.max(12,Math.floor((prev.maxDistance||32)/2));
    next.nearHomeOnly=true;
  } else if(cls==='critical'){
    baseCooldownMs=60000; fallback='go_home'; next.count=1; next.searchRadius=24; next.nearHomeOnly=true; next.recovery=true;
  } else if(cls==='cancelled'){
    baseCooldownMs=30000; fallback='go_home';
  }
  const multiplier=cls==='night'?1:Math.min(16,Math.pow(2,failures-1));
  const cooldownMs=Math.min(cls==='night'?7200000:1800000,baseCooldownMs*multiplier);
  return {class:cls,fallbackAction:fallback,cooldownMs,retryAt:now+cooldownMs,nextParams:next,failures};
}
function scheduleRetry(skillName,reason,params={},opts={}){
  if(!skillName||isSafeSkill(skillName)&&opts.force!==true&&classifyFailureReason(reason,skillName)!=='timeout') return null;
  const retry=ensureRetryState();
  const prev=retry.cooldowns[skillName]||{};
  const failures=(prev.failures||0)+1;
  let ti={}; try{ ti=timeInfo(); }catch(_){}
  const plan=retryPlanForFailure(skillName,reason,params,{failures,night:ti.night,secToDawn:ti.secToDawn,secToNight:ti.secToNight});
  const rec={skill:skillName,reason:String(reason||''),class:plan.class,fallbackAction:plan.fallbackAction,
    failures,cooldownMs:plan.cooldownMs,retryAt:plan.retryAt,nextParams:plan.nextParams,updatedAt:Date.now(),
    position:bot.entity?.position?{x:Math.round(bot.entity.position.x),y:Math.round(bot.entity.position.y),z:Math.round(bot.entity.position.z)}:null};
  retry.cooldowns[skillName]=rec;
  retry.history.push(rec); retry.history=retry.history.slice(-50);
  if(['stuck','unreachable'].includes(plan.class)&&bot.entity?.position){
    autopilot.blacklist.push({x:Math.floor(bot.entity.position.x),z:Math.floor(bot.entity.position.z),until:Date.now()+180000,reason:plan.class});
  }
  if(['hostile','stuck'].includes(plan.class)&&autopilot.home&&bot.entity?.position){
    const angle=Math.atan2(bot.entity.position.z-autopilot.home.z,bot.entity.position.x-autopilot.home.x);
    autopilot.memory.avoidSectors.push({angle,until:Date.now()+plan.cooldownMs,reason:plan.class,skill:skillName});
    autopilot.memory.avoidSectors=autopilot.memory.avoidSectors.filter(x=>x.until>Date.now()).slice(-20);
  }
  apEvent('retry-scheduled',`${skillName} class=${plan.class} failures=${failures} cooldownSec=${Math.round(plan.cooldownMs/1000)} fallback=${plan.fallbackAction}`);
  saveAutopilotState();
  return rec;
}
function retryInfo(skillName){
  const rec=ensureRetryState().cooldowns[skillName]||null;
  if(!rec) return null;
  return {...rec,active:Date.now()<(rec.retryAt||0),remainingMs:Math.max(0,(rec.retryAt||0)-Date.now())};
}
function adjustedRetryParams(skillName,params={}){
  const rec=retryInfo(skillName);
  return rec?{...(rec.nextParams||{}),...(params||{})}:params;
}
function clearRetryOnSuccess(skillName){
  const retry=ensureRetryState();
  if(retry.cooldowns[skillName]){ delete retry.cooldowns[skillName]; saveAutopilotState(); }
}
function makeExecutionFields(kind,id,name,type,params={}){
  const pred=predictedDurationSec(name,type,params);
  return {executionId:`${kind}-${id}`,skillName:name||null,goal:{type:type||name,...(params||{})},
    startConditions:executionStartSnapshot(),
    interruptConditions:['hp<=10+hostile<=12','hp<=6','food<=4','night-away-from-bed','sunset<homeEta+120s','homeDist>limit','danger>=70','stagnant>=45s','deadline'],
    predictedDurationSec:pred,predictedDurationMs:pred*1000,actualDurationMs:null,endReason:null,
    fallbackAction:isSafeSkill(name)?null:'go_home',cancelRequested:false,cancelReason:null};
}
function syncGoalFromTask(task){
  if(!task) { autopilot.goal={type:'idle'}; return autopilot.goal; }
  if(task.type==='skill') autopilot.goal={type:'skill',skill:task.skillName,taskId:task.id};
  else if(task.skillName==='sleep') autopilot.goal={type:'home',skill:'sleep',taskId:task.id};
  else if(task.skillName==='eat') autopilot.goal={type:'eat',taskId:task.id};
  else autopilot.goal={type:task.type,...(task.params||{}),taskId:task.id,skill:task.skillName||null};
  task.goal={...autopilot.goal};
  return autopilot.goal;
}
function releaseSkillManualBusy(sk){
  if(sk&&sk.async&&!sk.manualBusyReleased){ sk.manualBusyReleased=true; autopilot.manualBusy=Math.max(0,autopilot.manualBusy-1); }
}
function finishExecutionSkill(sk,status,reason,opts={}){
  if(!sk||(['succeeded','failed','cancelled'].includes(sk.status)&&sk.endedAt&&!opts.force)) return sk;
  sk.status=status; sk.reason=reason||sk.reason||status; sk.endReason=sk.reason; sk.endedAt=Date.now();
  sk.actualDurationMs=sk.startedAt?sk.endedAt-sk.startedAt:null;
  sk.progress=status==='succeeded'?1:(sk.progress||0);
  if(status==='succeeded') clearRetryOnSuccess(sk.name);
  else if(opts.scheduleRetry!==false) sk.retry=scheduleRetry(sk.name,sk.reason,sk.params||{});
  if(sk.fallbackAction===undefined||sk.fallbackAction===null) sk.fallbackAction=sk.retry?.fallbackAction||(isSafeSkill(sk.name)?null:'go_home');
  try{ recordSkillOutcome(sk); }catch(e){ console.log('record skill outcome fail',String(e.message||e)); }
  if(opts.syncTask!==false&&sk.taskId){
    const task=autopilot.tasks.find(t=>t.id===sk.taskId);
    if(task&&['running','paused','pending','deferred'].includes(task.status)){
      finishExecutionTask(task,status==='succeeded'?'completed':'failed',sk.reason,{syncSkill:false,scheduleRetry:false,select:opts.select});
    }
  }
  saveAutopilotState();
  return sk;
}
function finishExecutionTask(task,status,reason,opts={}){
  if(!task||(['completed','failed'].includes(task.status)&&task.endedAt&&!opts.force)) return task;
  const wasCurrent=autopilot.currentTaskId===task.id;
  task.status=status; task.reason=reason||task.reason||status; task.endReason=task.reason; task.endedAt=Date.now();
  task.actualDurationMs=task.startedAt?task.endedAt-task.startedAt:(task.createdAt?task.endedAt-task.createdAt:null);
  if(status==='completed') clearRetryOnSuccess(executionKeyForTask(task));
  else if(opts.scheduleRetry!==false&&!task.skillId) task.retry=scheduleRetry(executionKeyForTask(task),task.reason,task.params||{});
  if(task.fallbackAction===undefined||task.fallbackAction===null) task.fallbackAction=task.retry?.fallbackAction||(isSafeTask(task)?null:'go_home');
  apEvent(status==='completed'?'task-completed':'task-failed',`${task.id} ${task.type}${task.skillName?'/'+task.skillName:''} ${task.reason}`);
  if(opts.syncSkill!==false&&task.skillId){
    const sk=autopilot.skills.find(s=>s.id===task.skillId);
    if(sk&&sk.status==='running') finishExecutionSkill(sk,status==='completed'?'succeeded':'failed',task.reason,{syncTask:false,scheduleRetry:opts.scheduleRetry,select:false});
  }
  if(wasCurrent){
    autopilot.currentTaskId=null; autopilot.goal={type:'idle'}; autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.history=[];
    if(opts.select!==false&&typeof selectTask==='function') selectTask();
  }
  saveAutopilotState();
  return task;
}
function cancelExecutionSkill(sk,reason,opts={}){
  if(!sk||sk.status!=='running') return sk;
  sk.cancelRequested=true; sk.cancelReason=reason;
  if(sk.cancelToken){ sk.cancelToken.cancelled=true; sk.cancelToken.reason=reason; }
  releaseSkillManualBusy(sk);
  try{bot.pathfinder.stop();}catch(_){}
  clearControls();
  return finishExecutionSkill(sk,'cancelled',reason,opts);
}
function cancelExecutionTask(task,reason,opts={}){
  if(!task||!['running','paused','pending','deferred'].includes(task.status)) return task;
  task.cancelRequested=true; task.cancelReason=reason;
  const sk=task.skillId?autopilot.skills.find(s=>s.id===task.skillId):null;
  if(sk&&sk.status==='running') return cancelExecutionSkill(sk,reason,opts),task;
  return finishExecutionTask(task,'failed',reason,opts);
}
function cancelNonSafeExecutions(reason,opts={}){
  let count=0;
  for(const sk of [...autopilot.skills]) if(sk.status==='running'&&!isSafeSkill(sk.name)){ cancelExecutionSkill(sk,reason,{select:false,scheduleRetry:opts.scheduleRetry}); count++; }
  for(const task of [...autopilot.tasks]) if(['running','paused','pending','deferred'].includes(task.status)&&!isSafeTask(task)){ cancelExecutionTask(task,reason,{select:false,scheduleRetry:opts.scheduleRetry}); count++; }
  if(!isSafeGoal(autopilot.goal)){ autopilot.goal={type:'idle'}; autopilot.currentTaskId=null; count++; }
  if(count>0){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.history=[]; autopilot.huntPreyId=null; autopilot.lastPreyPos=null; }
  return count;
}
function discardAllExecutions(reason,opts={}){
  let count=0;
  for(const sk of [...autopilot.skills]) if(sk.status==='running'){ cancelExecutionSkill(sk,reason,{select:false,scheduleRetry:opts.scheduleRetry}); count++; }
  for(const task of [...autopilot.tasks]) if(['running','paused','pending','deferred'].includes(task.status)){ cancelExecutionTask(task,reason,{select:false,scheduleRetry:opts.scheduleRetry}); count++; }
  autopilot.currentTaskId=null; autopilot.goal={type:'idle'}; autopilot.exploreTarget=null; autopilot.exploreUntil=0;
  autopilot.history=[]; autopilot.huntPreyId=null; autopilot.lastPreyPos=null; autopilot.emergency=null;
  saveAutopilotState();
  return count;
}
function isPausedExpired(task,now=Date.now(),event=null){
  if(!task||task.status!=='paused') return false;
  if(event&&['death','respawn','dawn','restart'].includes(event)) return true;
  return !!(task.pauseExpiresAt&&now>=task.pauseExpiresAt);
}
function expirePausedAndDeferred(event=null){
  const now=Date.now(); let count=0;
  for(const task of [...autopilot.tasks]){
    if(task.status==='paused'&&isPausedExpired(task,now,event)){
      finishExecutionTask(task,'failed',`paused-expired:${task.pauseReason||task.reason||event||'timeout'}`,{select:false}); count++;
    } else if(task.status==='deferred'&&task.deferredExpiresAt&&now>=task.deferredExpiresAt){
      finishExecutionTask(task,'failed','deferred-expired:return-or-emergency-too-long',{select:false,scheduleRetry:false}); count++;
    }
  }
  if(count) apEvent('execution-expired',`${count} paused/deferred discarded event=${event||'timeout'}`);
  return count;
}
function clampHomeTarget(target,maxRadius=null){
  if(!target||!autopilot.home) return target;
  const caution=bot.health<=10||bot.food<=8;
  const limit=maxRadius||(caution?32:40);
  const dx=target.x-autopilot.home.x,dz=target.z-autopilot.home.z,d=Math.hypot(dx,dz);
  if(d<=limit||d===0) return target;
  return {...target,x:autopilot.home.x+dx/d*limit,z:autopilot.home.z+dz/d*limit};
}
function chooseReturnDetour(dest){
  const p=bot.entity?.position; if(!p||!dest) return null;
  const homeDistNow=autopilot.home?Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z):999;
  let best=null;
  for(let k=0;k<16;k++){
    const ang=k*Math.PI/8;
    for(const radius of [3,5,8,10,14]){
      const raw={x:p.x+Math.cos(ang)*radius,y:p.y,z:p.z+Math.sin(ang)*radius};
      const cand=clampHomeTarget(raw,44);
      const vc=(typeof voxelCell==='function')?voxelCell(Math.floor(cand.x),Math.floor(cand.z),p.y):null;
      if(!vc||vc.cost>=100||vc.water) continue;
      let plan=null; try{ plan=(typeof planAStar==='function')?planAStar(cand):null; }catch(_){}
      const planLen=plan&&plan.waypoints?plan.waypoints.length:999;
      const homeDist=autopilot.home?Math.hypot(cand.x-autopilot.home.x,cand.z-autopilot.home.z):radius;
      const progress=homeDistNow-homeDist;
      const score=(planLen>=999?10000:planLen*2)+homeDist-progress*2+(vc.cost||0)+Math.abs(vc.y-p.y)*20;
      if(!best||score<best.score) best={dest:cand,score,planLen,homeDist,angle:ang,radius};
    }
  }
  return best;
}
function emergencyReasonsForState(st){
  const reasons=[];
  if(!st||st.idleOnly||st.sleeping||st.dead) return reasons;
  const atHome=st.homeDist!==null&&st.homeDist<=3.5;
  const recoveryAllowed=!st.night&&st.hostileDist>16&&(atHome||(st.recoveryActive&&st.homeDist!==null&&st.homeDist<=24));
  if(st.hostileDist<=12&&st.hp<=10) reasons.push('hostile-low-hp');
  if(st.hp<=6&&!recoveryAllowed) reasons.push('hp-critical');
  if(st.food<=4&&!recoveryAllowed) reasons.push('food-critical');
  if(st.night&&(st.homeDist===null||st.homeDist>3.5||st.bedDist===null||st.bedDist>4.5||st.activeNonSafe)) reasons.push('night-away-from-bed');
  if(!st.night&&st.homeDist>3.5&&st.homeEtaSec!==null&&st.secToNight<=st.homeEtaSec+120) reasons.push('sunset-return-deadline');
  const limit=(st.hp<=10||st.food<=8)?32:44;
  if(st.homeDist!==null&&st.homeDist>limit&&st.activeNonSafe) reasons.push('home-distance-limit');
  if(st.dangerScore>=70&&!recoveryAllowed) reasons.push('danger-score');
  if(st.stagnantSec>=45&&st.activeNonSafe&&st.homeDist>3.5) reasons.push('stagnation');
  if(st.stagnantSec>=30&&st.returnActive&&st.homeDist>3.5) reasons.push('return-stagnation');
  return [...new Set(reasons)];
}
function liveEmergencyState(){
  const p=bot.entity?.position;
  const ti=timeInfo(), dg=dangerInfo();
  const hostile=nearestThreat();
  const homeDist=autopilot.home&&p?Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z):null;
  const bedDist=autopilot.bed&&p?Math.hypot(p.x-autopilot.bed.x,p.z-autopilot.bed.z):null;
  const activeNonSafe=autopilot.tasks.some(t=>['running','paused','pending','deferred'].includes(t.status)&&!isSafeTask(t))||
    autopilot.skills.some(s=>s.status==='running'&&!isSafeSkill(s.name))||!isSafeGoal(autopilot.goal);
  const returnActive=autopilot.goal?.type==='home'||autopilot.tasks.some(t=>t.status==='running'&&t.type==='home');
  const recoveryActive=autopilot.tasks.some(t=>t.status==='running'&&t.params?.recovery)||autopilot.skills.some(s=>s.status==='running'&&s.params?.recovery)||!!autopilot.goal?.recovery;
  const now=Date.now();
  if(p){
    const m=autopilot.emergencyMonitor=autopilot.emergencyMonitor||{lastPos:null,lastMoveAt:now};
    if(!m.lastPos||Math.hypot(p.x-m.lastPos.x,p.z-m.lastPos.z)>0.5){ m.lastPos={x:p.x,z:p.z}; m.lastMoveAt=now; }
  }
  const stagnantSec=autopilot.emergencyMonitor?Math.round((now-autopilot.emergencyMonitor.lastMoveAt)/1000):0;
  return {idleOnly:cfg.idleOnly,sleeping:!!bot.isSleeping,dead:bot.health<=0,hp:bot.health,food:bot.food,
    night:ti.night,secToNight:ti.secToNight,secToDawn:ti.secToDawn,homeDist,bedDist,homeEtaSec:ti.homeEtaSec,
    hostileDist:hostile&&p?hostile.position.distanceTo(p):999,hostileName:hostile?.name||null,
    dangerScore:dg.score,dangerReasons:dg.reasons,activeNonSafe,recoveryActive,returnActive,stagnantSec,timeInfo:ti,dangerInfo:dg};
}
function returnInProgress(){
  const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId&&t.status==='running');
  return !!(autopilot.emergency?.active||(cur&&isSafeTask(cur)&&(cur.priority>=90||cur.skillName==='sleep'))||(autopilot.goal?.type==='home'&&autopilot.emergency));
}
async function scaffoldSelfEscape(reason='return-stagnation'){
  if(autopilot.scaffoldBusy||Date.now()-(autopilot.lastScaffoldAt||0)<30000) return false;
  const item=bot.inventory.items().find(i=>['dirt','cobblestone','oak_planks','spruce_planks'].includes(i.name));
  if(!item||!bot.entity?.position) return false;
  autopilot.scaffoldBusy=true; autopilot.lastScaffoldAt=Date.now();
  try{
    const before=bot.entity.position.clone();
    await bot.equip(item,'hand');
    bot.setControlState('jump',true);
    await new Promise(r=>setTimeout(r,380));
    const bp=bot.entity.position.floored();
    const ref=bot.blockAt(bp.offset(0,-1,0));
    if(ref&&ref.boundingBox==='block') await bot.placeBlock(ref,new Vec3(0,1,0));
    await new Promise(r=>setTimeout(r,350));
    apEvent('scaffold-escape',reason+' placed '+item.name+' y '+before.y.toFixed(1)+'->'+bot.entity.position.y.toFixed(1));
    autopilot.pathKey='';
    return bot.entity.position.y>before.y+0.5;
  }catch(e){ apEvent('scaffold-escape-failed',reason+' '+String(e.message||e)); return false; }
  finally{ bot.setControlState('jump',false); clearControls(); autopilot.scaffoldBusy=false; }
}
function emergencyController(source='planning'){
  if(cfg.idleOnly||!bot.entity?.position||bot.health===undefined||bot.health<=0) return null;
  expirePausedAndDeferred();
  const st=liveEmergencyState();
  const reasons=emergencyReasonsForState(st);
  if(!reasons.length){
    if(st.sleeping&&autopilot.emergency?.active) return {reasons:autopilot.emergency.reasons,action:autopilot.emergency.action,cancelled:0,task:null,sleeping:true};
    if(autopilot.emergency?.active){
      apEvent('emergency-clear',`${autopilot.emergency.reasons.join(',')} source=${source}`);
      autopilot.emergency=null;
      for(const t of autopilot.tasks) if(t.status==='deferred'){ t.status='pending'; t.reason=null; }
      selectTask(); saveAutopilotState();
    }
    return null;
  }
  const atHome=st.homeDist!==null&&st.homeDist<=3.5;
  const bedNear=st.bedDist!==null&&st.bedDist<=4.5;
  let action='return-home';
  if(st.night&&(atHome||bedNear)) action=autopilot.bed?'sleep':'shelter';
  else if(!autopilot.home) action='shelter';
  else if(atHome) action=st.night?(autopilot.bed?'sleep':'shelter'):'wait-home';
  const already=autopilot.emergency?.active&&autopilot.emergency.action===action;
  const cancelled=cancelNonSafeExecutions(`emergency:${reasons.join(',')}`,{scheduleRetry:true});
  autopilot.emergency={active:true,reasons,action,source,startedAt:autopilot.emergency?.startedAt||Date.now(),updatedAt:Date.now(),
    hp:st.hp,food:st.food,homeDist:st.homeDist===null?null:Math.round(st.homeDist*10)/10,hostile:st.hostileName,hostileDist:Math.round(st.hostileDist*10)/10};
  let task=null;
  if(action==='return-home'||action==='sleep'){
    const currentHome=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId&&t.status==='running'&&t.type==='home');
    if(already&&currentHome){ task=currentHome; syncGoalFromTask(task); }
    else task=forceReturnHome(`emergency:${reasons.join(',')}`,{action,preserveDetour:true});
  } else {
    autopilot.goal={type:autopilot.home?'home':'idle',emergency:action}; autopilot.pathKey='';
    clearControls(); try{bot.pathfinder.stop();}catch(_){}
  }
  if(action==='return-home'&&reasons.includes('return-stagnation')&&Date.now()-(autopilot.lastReturnDetourAt||0)>20000&&autopilot.home&&bot.entity?.position){
    const p=bot.entity.position;
    if(bot.inventory.items().some(i=>['dirt','cobblestone','oak_planks','spruce_planks'].includes(i.name))){
      autopilot.lastReturnDetourAt=Date.now();
      scaffoldSelfEscape('return-stagnation').catch(()=>{});
    } else {
    const chosen=chooseReturnDetour(autopilot.home);
    const side=chosen?Math.round(chosen.angle*100)/100:0;
    const dest=chosen?chosen.dest:clampHomeTarget({x:p.x-12,y:p.y,z:p.z-12},44);
    autopilot.exploreTarget=dest; autopilot.exploreUntil=Date.now()+20000; autopilot.lastReturnDetourAt=Date.now(); autopilot.pathKey='';
    autopilot.blacklist.push({x:Math.floor(p.x),z:Math.floor(p.z),until:Date.now()+180000,reason:'return-stagnation'});
    apEvent('return-detour',`stagnant return; detour ${Math.round(dest.x)},${Math.round(dest.z)} angle=${side} planLen=${chosen?.planLen??'?'}`);
    }
  }
  if(!already||cancelled) apEvent('emergency-control',`reasons=${reasons.join(',')} action=${action} cancelled=${cancelled} hp=${st.hp} food=${st.food} homeDist=${st.homeDist===null?'?':st.homeDist.toFixed(1)}`);
  saveAutopilotState();
  return {reasons,action,cancelled,task};
}
function validateExecutionConsistency(){
  let fixed=0;
  const running=autopilot.tasks.filter(t=>t.status==='running');
  if(running.length>1){
    const keep=[...running].sort((a,b)=>(isSafeTask(b)-isSafeTask(a))||b.priority-a.priority||a.id-b.id)[0];
    for(const t of running) if(t!==keep){ cancelExecutionTask(t,'inconsistent-multiple-running',{select:false}); fixed++; }
  }
  let cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId);
  if(cur&&cur.status!=='running'){ autopilot.currentTaskId=null; cur=null; fixed++; }
  const run=autopilot.tasks.find(t=>t.status==='running');
  if(run&&autopilot.currentTaskId!==run.id){ autopilot.currentTaskId=run.id; cur=run; fixed++; }
  if(cur){
    const expectedType=cur.type==='skill'?'skill':(cur.skillName==='sleep'?'home':(cur.skillName==='eat'?'eat':cur.type));
    if(autopilot.goal?.type!==expectedType||autopilot.goal?.taskId!==cur.id){ syncGoalFromTask(cur); fixed++; }
  } else if(!autopilot.emergency&&!['idle','home'].includes(autopilot.goal?.type)){
    autopilot.goal={type:'idle'}; fixed++;
  }
  for(const sk of autopilot.skills.filter(s=>s.status==='running')){
    const task=sk.taskId?autopilot.tasks.find(t=>t.id===sk.taskId):null;
    if(task&&['completed','failed'].includes(task.status)){ finishExecutionSkill(sk,task.status==='completed'?'succeeded':'failed',task.reason||'task finished',{syncTask:false}); fixed++; }
  }
  if(fixed&&Date.now()-(autopilot.lastConsistencyLogAt||0)>15000){ autopilot.lastConsistencyLogAt=Date.now(); apEvent('execution-consistency-fixed',String(fixed)); }
  return fixed;
}
function executionStatus(){
  const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId)||null;
  return {emergency:autopilot.emergency||null,returnInProgress:returnInProgress(),goal:autopilot.goal,currentTask:cur,
    runningSkills:autopilot.skills.filter(s=>s.status==='running'),pausedTasks:autopilot.tasks.filter(t=>t.status==='paused'),
    deferredTasks:autopilot.tasks.filter(t=>t.status==='deferred'),retryCooldowns:ensureRetryState().cooldowns,
    avoidSectors:(autopilot.memory.avoidSectors||[]).filter(x=>x.until>Date.now())};
}
function runExecutionSelfTests(){
  const tests=[];
  const check=(name,ok,detail)=>tests.push({name,ok:!!ok,detail});
  const base={idleOnly:false,sleeping:false,dead:false,hp:20,food:20,night:false,secToNight:500,homeDist:10,bedDist:10,homeEtaSec:60,hostileDist:999,dangerScore:0,activeNonSafe:true,stagnantSec:0};
  check('hostile-low-hp',emergencyReasonsForState({...base,hp:10,hostileDist:8}).includes('hostile-low-hp'));
  check('hp-critical-away',emergencyReasonsForState({...base,hp:6}).includes('hp-critical'));
  check('food-critical-away',emergencyReasonsForState({...base,food:4}).includes('food-critical'));
  check('night-away',emergencyReasonsForState({...base,night:true,homeDist:20,bedDist:20}).includes('night-away-from-bed'));
  check('sunset-deadline',emergencyReasonsForState({...base,secToNight:170,homeEtaSec:60}).includes('sunset-return-deadline'));
  check('home-limit',emergencyReasonsForState({...base,homeDist:45}).includes('home-distance-limit'));
  check('stagnation',emergencyReasonsForState({...base,stagnantSec:45}).includes('stagnation'));
  check('return-stagnation',emergencyReasonsForState({...base,activeNonSafe:false,returnActive:true,stagnantSec:30}).includes('return-stagnation'));
  check('recovery-at-home-no-emergency',emergencyReasonsForState({...base,hp:6,food:4,homeDist:1,bedDist:1,dangerScore:75}).length===0);
  check('recovery-hunt-within-24-no-emergency',emergencyReasonsForState({...base,hp:8,food:4,homeDist:12,bedDist:12,dangerScore:60,recoveryActive:true}).length===0);
  check('classify-critical',classifyFailureReason('emergency:food-critical','hunt_food')==='critical');
  check('classify-material',classifyFailureReason('missing materials cobble=2','craft_tools')==='material');
  check('classify-unreachable',classifyFailureReason('prey unreachable','hunt_food')==='unreachable');
  check('classify-night',classifyFailureReason('emergency:night-away-from-bed','hunt_food')==='hostile'||classifyFailureReason('night return','hunt_food')==='night');
  const timeoutPlan=retryPlanForFailure('hunt_food','timeout',{count:4,searchRadius:32},{failures:2,now:1000});
  check('timeout-retry-reduces-target',timeoutPlan.nextParams.count===2&&timeoutPlan.nextParams.searchRadius===16&&timeoutPlan.cooldownMs===240000,timeoutPlan);
  const materialPlan=retryPlanForFailure('craft_tools','missing materials cobble=2',{},{failures:1,now:1000});
  check('material-fallback-collect',materialPlan.fallbackAction==='gather_stone',materialPlan);
  const nightPlan=retryPlanForFailure('hunt_food','night return',{},{failures:1,now:1000,night:true,secToDawn:500});
  check('night-cooldown-until-dawn',nightPlan.fallbackAction==='sleep'&&nightPlan.cooldownMs===560000,nightPlan);
  check('paused-expiry',isPausedExpired({status:'paused',pauseExpiresAt:1000},1000)&&isPausedExpired({status:'paused',pauseExpiresAt:999999},1000,'dawn'));
  return {ok:tests.every(t=>t.ok),tests};
}

function setupMovements(){
  const movements=new Movements(bot);
  movements.canDig=false; movements.allowParkour=false; movements.allowSprinting=!cfg.idleOnly;
  movements.maxDropDown=3; movements.digCost=1000; movements.placeCost=cfg.idleOnly?1000:1;
  movements.liquidCost=50; movements.entityCost=10; movements.canOpenDoors=!cfg.idleOnly;
  for(const n of ['lava','fire','cobweb','sweet_berry_bush']) if(bot.registry.blocksByName[n]) movements.blocksToAvoid.add(bot.registry.blocksByName[n].id);
  for(const b of Object.values(bot.registry.blocksByName)) if(b.name.endsWith('_leaves')||b.name.endsWith('_log')) movements.blocksCantBreak.add(b.id);
  if(typeof autopilot!=='undefined' && autopilot.blacklist) movements.exclusionAreasStep.push((block)=>block?.position&&autopilot.blacklist.some(c=>Date.now()<c.until&&Math.abs(block.position.x-c.x)<=1&&Math.abs(block.position.z-c.z)<=1)?100:0);
  movements.scaffoldingBlocks=cfg.idleOnly?[]:['dirt','cobblestone','spruce_planks','oak_planks'].map(n=>bot.registry.blocksByName[n]?.id).filter(x=>x!==undefined);
  bot.pathfinder.setMovements(movements);
}
// ===== Ground / fall check + A* planning on costmap =====
function groundYAt(x,z,fromY){
  for(let y=Math.floor(fromY)+2;y>=Math.floor(fromY)-12;y--){
    const n=blockName(new Vec3(x,y,z));
    if(n==='water'||n==='lava') return {y:y+1,name:n};
    if(isSolid(n)||n.endsWith('_leaves')) return {y:y+1,name:n};
  }
  return null;
}
function dropAhead(dx,dz,dist=2){
  const p=bot.entity.position, l=Math.hypot(dx,dz)||1;
  const ax=Math.floor(p.x+dx/l*dist), az=Math.floor(p.z+dz/l*dist);
  const g=groundYAt(ax,az,p.y);
  if(!g) return {drop:99,ground:null,x:ax,z:az};
  return {drop:p.y-g.y,ground:g,x:ax,z:az};
}

// 3D voxel standable cell: floor solid, feet+head passable, above-head checked
function voxelCell(x,z,refY){
  const top=Math.floor(refY)+3;
  for(let y=top;y>=Math.floor(refY)-12;y--){
    const below=blockName(new Vec3(x,y-1,z));
    const feet=blockName(new Vec3(x,y,z));
    const head=blockName(new Vec3(x,y+1,z));
    const above=blockName(new Vec3(x,y+2,z));
    if(below==='lava'||feet==='lava') return {x,y,z,cost:100,below,feet,head,above,standable:false};
    if(feet==='water'&&(isSolid(below)||below==='water')) return {x,y,z,cost:35,below,feet,head,above,standable:true,water:true};
    if(!isSolid(below)) continue;
    if(isSolid(feet)||isSolid(head)) continue;
    let cost=1;
    if(head.endsWith('_leaves')) cost=70;
    else if(feet.endsWith('_leaves')) cost=45;
    else if(feet.endsWith('_log')||head.endsWith('_log')) cost=60;
    if(isSolid(above)) cost=Math.max(cost,25);
    return {x,y,z,cost,below,feet,head,above,standable:true,ceiling:isSolid(above)};
  }
  return null;
}
function planAStar(target){
  const p=bot.entity.position, base=p.floored(), R=16;
  const gx=Math.max(base.x-R,Math.min(base.x+R,Math.floor(target.x)));
  const gz=Math.max(base.z-R,Math.min(base.z+R,Math.floor(target.z)));
  const cells=new Map();
  const hostiles=Object.values(bot.entities||{}).filter(e=>e&&e.position&&isThreat(e));
  for(let dz=-R;dz<=R;dz++) for(let dx=-R;dx<=R;dx++){
    const x=base.x+dx,z=base.z+dz,vc=voxelCell(x,z,p.y);
    if(!vc) continue;
    let cost=vc.cost;
    const drop=p.y-vc.y;
    if(drop>=3) cost=100; else if(drop>=2) cost=Math.max(cost,60);
    for(const h of hostiles){ const d=Math.hypot(h.position.x-x,h.position.z-z); if(d<6) cost+=30*(1-d/6); }
    if(autopilot.blacklist?.some(c=>Date.now()<c.until&&c.x===x&&c.z===z)) cost+=50;
    cells.set(x+','+z,{x,y:vc.y,z,cost,feet:vc.feet,head:vc.head,ceiling:vc.ceiling});
  }
  const start=cells.get(base.x+','+base.z), goal=cells.get(gx+','+gz);
  if(!start||!goal) return null;
  const open=[start], came=new Map(), gScore=new Map([[start.x+','+start.z,0]]);
  const h=c=>Math.hypot(c.x-goal.x,c.z-goal.z);
  let guard=0;
  while(open.length&&guard++<3000){
    open.sort((a,b)=>(gScore.get(a.x+','+a.z)+h(a))-(gScore.get(b.x+','+b.z)+h(b)));
    const cur=open.shift();
    if(cur===goal){
      const path=[]; let c=cur;
      while(c){ path.unshift({x:c.x+0.5,y:c.y,z:c.z+0.5,cost:c.cost}); c=came.get(c.x+','+c.z); }
      const avoided=path.filter(w=>w.cost>10).length;
      // thin waypoints: keep direction changes and every 4th point for straight runs
      const thinned=path.filter((w,i)=>{
        if(i===0||i===path.length-1) return true;
        const a=path[i-1],b=path[i+1];
        const d1x=Math.sign(w.x-a.x),d1z=Math.sign(w.z-a.z),d2x=Math.sign(b.x-w.x),d2z=Math.sign(b.z-w.z);
        return d1x!==d2x||d1z!==d2z||w.y!==a.y||i%4===0;
      });
      autopilot.plan={waypoints:thinned,rawLength:path.length,length:thinned.length,avoidedHighCost:avoided,at:Date.now(),target:{x:target.x,y:target.y,z:target.z}};
      apEvent('plan',`A* len ${path.length} highCostCells ${avoided} to ${gx},${gz}`);
      return autopilot.plan;
    }
    for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]){
      const nb=cells.get((cur.x+dx)+','+(cur.z+dz)); if(!nb||nb.cost>=100) continue;
      if(nb.y-cur.y>1.01) continue; // voxel: climb at most 1 block
      if(cur.y-nb.y>=3) continue; // voxel: drop at most 2
      const ng=gScore.get(cur.x+','+cur.z)+Math.hypot(dx,dz)*(1+nb.cost/10)+Math.max(0,nb.y-cur.y-1)*20+Math.max(0,cur.y-nb.y-1)*10;
      const k=nb.x+','+nb.z;
      if(ng<(gScore.get(k)??Infinity)){ gScore.set(k,ng); came.set(k,cur); if(!open.includes(nb)) open.push(nb); }
    }
  }
  apEvent('plan-failed',`no A* path to ${gx},${gz}`);
  return null;
}

function smoothLookYaw(desiredYaw){
  if(autopilot.smoothYaw===null||autopilot.smoothYaw===undefined) autopilot.smoothYaw=bot.entity.yaw;
  let diff=((desiredYaw-autopilot.smoothYaw+Math.PI*3)%(Math.PI*2))-Math.PI;
  const maxStep=0.22; // rad per 100ms tick: no sudden turns
  diff=Math.max(-maxStep,Math.min(maxStep,diff));
  autopilot.smoothYaw+=diff;
  bot.look(autopilot.smoothYaw,0.02,false).catch(()=>{});
  return Math.abs(diff);
}
function needsJumpAhead(dx,dz){
  const p=bot.entity.position, l=Math.hypot(dx,dz)||1, ux=dx/l, uz=dz/l;
  for(const d of [1,1.8,2.6]){
    const cx=Math.floor(p.x+ux*d), cz=Math.floor(p.z+uz*d);
    const vc=voxelCell(cx,cz,p.y);
    if(vc&&vc.y-p.y>0.55&&vc.y-p.y<=1.05) return true; // 1-block step ahead: jump early
    const feet=bot.blockAt(new Vec3(cx,Math.floor(p.y),cz));
    if(feet&&feet.boundingBox==='block'&&vc&&vc.y-p.y<=1.05) return true;
  }
  return false;
}
function directMoveToward(target,sprint=true){
  if(!target) return;
  const p=bot.entity.position;
  // steer to a far thinned waypoint when a plan toward this target exists
  let steer=target;
  const plan=autopilot.plan;
  if(plan&&plan.waypoints&&plan.waypoints.length>2&&plan.target&&Math.hypot(plan.target.x-target.x,plan.target.z-target.z)<3){
    const ahead=plan.waypoints.find(w=>Math.hypot(w.x-p.x,w.z-p.z)>=5);
    if(ahead) steer=ahead;
  }
  autopilot.steerTarget={x:steer.x,y:steer.y,z:steer.z};
  const dx=steer.x-p.x, dz=steer.z-p.z, dist=Math.hypot(dx,dz);
  const dropInfo=dropAhead(dx,dz,2.5);
  const maxDrop=bot.health<=8?2:4;
  if(bot.entity.onGround&&dropInfo.drop>=maxDrop&&dist>2){
    bot.setControlState('forward',false); bot.setControlState('sprint',false);
    bot.setControlState('sneak',true);
    bot.setControlState('left',true); bot.setControlState('right',false);
    if(Date.now()-(autopilot.lastDropEventAt||0)>3000){ autopilot.lastDropEventAt=Date.now();
      apEvent('drop-avoid',`drop ${dropInfo.drop.toFixed(1)} at ${dropInfo.x},${dropInfo.z} ground ${dropInfo.ground?.name}`); }
    return;
  }
  bot.setControlState('sneak',false);
  const yaw=Math.atan2(-dx,-dz);
  smoothLookYaw(yaw);
  bot.setControlState('forward',true);
  bot.setControlState('sprint',!!sprint&&dist>3.5&&(bot.food===undefined||bot.food>6));
  bot.setControlState('back',false);
  // lookahead 1-3 blocks: avoid wall before hitting it, jump step early
  const l=dist||1, ux=dx/l, uz=dz/l;
  let wallAhead=false, clearerDir=1;
  for(const d of [1.6,2.4,3.2]){
    const cx=Math.floor(p.x+ux*d), cz=Math.floor(p.z+uz*d);
    const vc=voxelCell(cx,cz,p.y);
    if(!vc||vc.y-p.y>1.05||vc.cost>=100){ wallAhead=true;
      const lx=Math.floor(p.x+ux*d-uz*1.5), lz=Math.floor(p.z+uz*d+ux*1.5);
      const rx=Math.floor(p.x+ux*d+uz*1.5), rz=Math.floor(p.z+uz*d-ux*1.5);
      const lv=voxelCell(lx,lz,p.y), rv=voxelCell(rx,rz,p.y);
      clearerDir=((lv?lv.cost:100)<=(rv?rv.cost:100))?1:-1;
      break;
    }
  }
  if(wallAhead&&Date.now()>=autopilot.strafeUntil){
    autopilot.strafeUntil=Date.now()+600; autopilot.strafeDir=clearerDir;
    if(Date.now()-(autopilot.lastReplanEventAt||0)>2500){ autopilot.lastReplanEventAt=Date.now(); autopilot.pathKey=null;
      apEvent('front-blocked-replan','lookahead wall, strafe to clearer side'); }
  }
  bot.setControlState('jump',!!(bot.entity.onGround&&(needsJumpAhead(dx,dz)||target.y>p.y+0.6)));
  if(Date.now()<autopilot.strafeUntil){
    bot.setControlState('left',autopilot.strafeDir>0);
    bot.setControlState('right',autopilot.strafeDir<0);
  } else { bot.setControlState('left',false); bot.setControlState('right',false); }
}
function pathTo(target,range=1,force=false){
  const key=[Math.round(target.x),Math.round(target.y),Math.round(target.z),range].join(',');
  const moving=typeof bot.pathfinder.isMoving==='function' ? bot.pathfinder.isMoving() : false;
  if(!force && key===autopilot.pathKey && moving) return;
  if(!force && key===autopilot.pathKey && Date.now()-autopilot.pathIssuedAt<2500) return;
  try{ planAStar(target); }catch(e){ console.log('plan error',String(e.message||e)); }
  setupMovements();
  autopilot.pathKey=key; autopilot.pathIssuedAt=Date.now(); autopilot.replanCount++;
  try{ bot.pathfinder.setGoal(new goals.GoalNear(target.x,target.y,target.z,range),false); }
  catch(e){ console.log('autopilot path error',String(e.message||e)); }
}
function nearestEntity(pred){
  return Object.values(bot.entities||{}).filter(e=>e&&e.position&&e!==bot.entity&&pred(e))
    .sort((a,b)=>a.position.distanceTo(bot.entity.position)-b.position.distanceTo(bot.entity.position))[0]||null;
}
async function autopilotTick(){
  if(autopilot.ticking || !bot.entity?.position || bot.health===undefined) return;
  autopilot.ticking=true;
  try{
    const p=bot.entity.position;
    if(autopilot.lastPos){
      if(Math.hypot(p.x-autopilot.lastPos.x,p.z-autopilot.lastPos.z)>0.05){ autopilot.moveSamples++; autopilot.lastMoveAt=Date.now(); }
      else autopilot.stillSamples++;
    }
    autopilot.lastPos=p.clone();
    if(cfg.idleOnly){
      if(bot.isSleeping){ clearControls(); try{bot.pathfinder.stop();}catch(_){} apAction('idle-sleeping','sleeping in nearby bed'); return; }
      if(autopilot.idleSleepBusy || autopilot.idlePoppyBusy || autopilot.idleEating || autopilot.chatActionBusy) return;
      if(cfg.idleSleep && autopilot.spawnedAt && Date.now()-autopilot.spawnedAt>5000 && isIdleSleepTime() && Date.now()>=(autopilot.manualWakeUntil||0) && Date.now()-(autopilot.lastIdleSleepAt||0)>=cfg.idleSleepRetryMs){
        apAction('idle-sleep','night; checking nearby bed');
        await processIdleSleep(false);
        return;
      }
      const goal=autopilot.goal||{type:'idle'};
      if(goal.type==='goto' && goal.x!==undefined){
        const dist=Math.hypot(p.x-goal.x,p.z-goal.z);
        const range=goal.range??0.75;
        if(dist<=range && Math.abs(p.y-goal.y)<1.5){
          clearControls(); try{bot.pathfinder.stop();}catch(_){}
          const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId);
          if(cur) finishExecutionTask(cur,'completed','arrived',{select:false,scheduleRetry:false});
          autopilot.currentTaskId=null; autopilot.goal={type:'idle'};
          autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.history=[];
          apAction('idle-only','arrived; standing still');
          apEvent('idle-only-arrived',`${goal.x},${goal.y},${goal.z}`);
          if(goal.notify) chatReply(goal.notify.channel,goal.notify.username,'到着しました。その場で待機します');
          return;
        }
        if(goal.deadline && Date.now()>goal.deadline){ const notify=goal.notify; stopChatMovement(); if(notify) chatReply(notify.channel,notify.username,'到着できませんでした。その場で待機します'); return; }
        if(cfg.idleEat && bot.food!==undefined && bot.food<=cfg.idleEatAt && Date.now()-(autopilot.lastIdleEatAt||0)>10000){ autopilot.idleEating=true; autopilot.lastIdleEatAt=Date.now(); clearControls(); try{bot.pathfinder.stop();}catch(_){} try{const r=await eatIdleFood(); apEvent('idle-eat',r.ok?`ate ${r.ate} food ${r.food}`:`failed ${r.error||'unknown'}`);}catch(e){apEvent('idle-eat',`failed ${String(e.message||e)}`);}finally{autopilot.idleEating=false; clearControls(); try{bot.pathfinder.stop();}catch(_){} autopilot.pathKey='';} return; }
        pathTo(goal,range);
        if(dist<6 || Date.now()-autopilot.lastMoveAt>1800) directMoveToward(goal,false);
        apAction('idle-only-goto',`path to ${goal.x},${goal.y},${goal.z} dist ${dist.toFixed(1)}`);
        return;
      }

      if(goal.type==='follow' && goal.username){
        if(cfg.idleEat && bot.food!==undefined && bot.food<=cfg.idleEatAt && Date.now()-(autopilot.lastIdleEatAt||0)>10000){ autopilot.idleEating=true; autopilot.lastIdleEatAt=Date.now(); clearControls(); try{bot.pathfinder.stop();}catch(_){} try{const r=await eatIdleFood(); apEvent('idle-eat',r.ok?`ate ${r.ate} food ${r.food}`:`failed ${r.error||'unknown'}`);}catch(e){apEvent('idle-eat',`failed ${String(e.message||e)}`);}finally{autopilot.idleEating=false; clearControls(); try{bot.pathfinder.stop();}catch(_){} autopilot.pathKey='';} return; }
        const target=bot.players[goal.username]?.entity;
        if(!target?.position){
          clearControls(); try{bot.pathfinder.stop();}catch(_){}
          if(goal.notify && Date.now()-(goal.lostNotifiedAt||0)>30000){ goal.lostNotifiedAt=Date.now(); chatReply(goal.notify.channel,goal.notify.username,`${goal.username}の位置が見えません。待機します`); }
          apAction('idle-follow',`waiting for ${goal.username}`);
          return;
        }
        const dist=p.distanceTo(target.position);
        if(dist<=2.5){ clearControls(); try{bot.pathfinder.stop();}catch(_){} apAction('idle-follow',`near ${goal.username}`); return; }
        pathTo(target.position,2);
        if(dist<6 || Date.now()-autopilot.lastMoveAt>1800) directMoveToward(target.position,false);
        apAction('idle-follow',`following ${goal.username} dist ${dist.toFixed(1)}`);
        return;
      }
      autopilot.goal={type:'idle'}; autopilot.currentTaskId=null;
      autopilot.exploreTarget=null; autopilot.exploreUntil=0;
      clearControls(); try{bot.pathfinder.stop();}catch(_){}
      if(cfg.idleEat && bot.food!==undefined && bot.food<=cfg.idleEatAt && !autopilot.idleEating && Date.now()-(autopilot.lastIdleEatAt||0)>10000){
        autopilot.idleEating=true; autopilot.lastIdleEatAt=Date.now();
        apAction('idle-eat',`food ${bot.food} <= ${cfg.idleEatAt}`);
        try{
          const r=await eatIdleFood();
          apEvent('idle-eat',r.ok?`ate ${r.ate} food ${r.food}`:`failed ${r.error||'unknown'}`);
        }catch(e){
          apEvent('idle-eat',`failed ${String(e.message||e)}`);
        }finally{
          autopilot.idleEating=false; clearControls(); try{bot.pathfinder.stop();}catch(_){}
        }
        return;
      }

      if(cfg.idlePoppy && autopilot.spawnedAt && Date.now()-autopilot.spawnedAt>5000 && !autopilot.idlePoppyBusy && Date.now()-(autopilot.lastIdlePoppyAt||0)>=cfg.idlePoppyIntervalMs){
        apAction('idle-poppy','checking nearby chest for poppy');
        await processIdlePoppy();
        return;
      }
      apAction('idle-only','standing still');
      return;
    }
    autopilot.history.push({t:Date.now(),x:p.x,z:p.z});
    autopilot.history=autopilot.history.filter(h=>Date.now()-h.t<30000);
    if(autopilot.manualBusy>0||Date.now()<(autopilot.manualHoldUntil||0)){ apAction('manual','paused for manual command'); return; }
    if(Date.now()<autopilot.reflexUntil) return;
    if(bot.isSleeping){ apAction('sleeping','sleeping'); return; }
    const goal=autopilot.goal||{type:'idle'};
    const base=p.floored();
    const feet=blockName(base), head=blockName(base.offset(0,1,0)), below=blockName(base.offset(0,-1,0));
    // Safety: lava
    if(feet==='lava'||head==='lava'||below==='lava'){
      try{bot.pathfinder.stop();}catch(_){}
      const dest=autopilot.home||{x:p.x+8,y:p.y+1,z:p.z};
      directMoveToward(dest,true); bot.setControlState('jump',true);
      apAction('flee-lava','jump away from lava'); return;
    }
    // Safety: hostile close (except explicit fight goal)
    const hostile=nearestThreat();
    const hostileDist=hostile?hostile.position.distanceTo(p):999;
    const atHome1=autopilot.home&&p.distanceTo(new Vec3(autopilot.home.x,autopilot.home.y,autopilot.home.z))<4;
    if(hostile && hostileDist<=8 && goal.type!=='fight' && !(atHome1&&hostileDist>6)){
      try{bot.pathfinder.stop();}catch(_){}
      const fd=fleeDirection(hostile);
      directMoveToward(fd.dest,true);
      apAction('flee-hostile',`flee ${hostile.name} dist ${hostileDist.toFixed(1)} off ${fd.off.toFixed(2)}`); return;
    }
    // Safety: water / oxygen
    if(feet==='water'||head==='water'||(bot.oxygenLevel!==undefined&&bot.oxygenLevel<15)){
      try{bot.pathfinder.stop();}catch(_){}
      const shore=nearestShore(p); const dest=shore||(goal.x!==undefined?goal:autopilot.home)||{x:p.x+8,y:p.y+1,z:p.z};
      directMoveToward(dest,true); bot.setControlState('jump',true);
      apAction('swim','surface and swim to land/goal'); return;
    }
    // Safety: eat
    if(((bot.food!==undefined&&bot.food<=14)||(bot.health<=12&&bot.food<18)) && Date.now()-autopilot.lastEatAt>6000){
      autopilot.lastEatAt=Date.now();
      const r=await eatBest().catch(e=>({ok:false,error:String(e.message||e)}));
      if(r.ok){ apAction('eat',`ate ${r.ate}`); return; }
    }
    // Night: return home and sleep
    const night=bot.time && bot.time.timeOfDay>=12500 && bot.time.timeOfDay<23500;
    if(night && !autopilot.home){ autopilot.home={x:Math.floor(p.x),y:Math.floor(p.y),z:Math.floor(p.z)}; apEvent('night-shelter','no home: shelter here until dawn'); }
    if(night && autopilot.home && goal.type!=='fight'){
      const homeDist=Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z);
      const shelterMats=['dirt','cobblestone','oak_planks','dark_oak_planks','birch_planks','spruce_planks'];
      const canSeal=shelterMats.some(m=>itemCount(m)>=5);
      const shelterHere=canSeal&&(homeDist>72||(homeDist>20&&(bot.health<=6||bot.food<=4)));
      if(homeDist>3&&!shelterHere){ pathTo(autopilot.home,1); if(Date.now()-autopilot.lastMoveAt>1800) directMoveToward(autopilot.home,true); apAction('return-home',canSeal?'night return home':'night return home: no shelter materials'); return; }
      if(autopilot.bed && Date.now()-autopilot.lastSleepAt>8000){
        autopilot.lastSleepAt=Date.now();
        const bedBlock=bot.blockAt(new Vec3(autopilot.bed.x,autopilot.bed.y,autopilot.bed.z));
        if(bedBlock && bedBlock.name.endsWith('_bed')){
          try{ clearControls(); await bot.sleep(bedBlock); apAction('sleeping','sleep in bed'); return; }
          catch(e){ apAction('home',`sleep failed ${String(e.message||e)}`); }
        }
      }
      // seal a dirt/plank shelter around us at night (no bed yet)
      if((!autopilot.bed||shelterHere) && Date.now()-(autopilot.lastSealAt||0)>20000){
        autopilot.lastSealAt=Date.now();
        const mats=['dirt','cobblestone','oak_planks','dark_oak_planks','birch_planks','spruce_planks'];
        const bx=Math.floor(p.x),by=Math.floor(p.y),bz=Math.floor(p.z);
        let placed=0;
        for(const [ox,oy,oz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,1,0],[-1,1,0],[0,1,1],[0,1,-1],[0,2,0]]){
          const mat=mats.find(m=>itemCount(m)>0); if(!mat) break;
          try{ await placeItemAt(mat,bx+ox,by+oy,bz+oz); placed++; }catch(_){}
        }
        if(placed) apEvent('shelter-seal',`placed ${placed} blocks at ${bx},${by},${bz}`);
      }
      clearControls(); apAction('home','at home at night'); return;
    }
    // Stuck / loop detection for movement goals
    const movementGoal=['goto','home','hunt','follow'].includes(goal.type);
    if(movementGoal && Date.now()-autopilot.lastMoveAt>2200){
      autopilot.lastMoveAt=Date.now();
      autopilot.strafeDir*=-1; autopilot.strafeUntil=Date.now()+800;
      apAction('stuck','clearHead + dig ahead + strafe');
      await clearHeadObstacles('autopilot-stuck').catch(()=>[]);
      // 進行方向の足元・頭のブロックを掘る(保護ブロック除く)
      const dest=(goal.x!==undefined?goal:autopilot.home)||p;
      const dx=Math.sign(dest.x-p.x), dz=Math.sign(dest.z-p.z);
      for(const [ox,oy,oz] of [[dx,0,dz],[dx,1,dz],[0,0,dz],[dx,0,0]]){
        if(!ox&&!oz) continue;
        const b=bot.blockAt(base.offset(ox,oy,oz));
        if(b&&b.boundingBox==='block'&&!isProtectedBlock(b)&&b.name.endsWith('_leaves')&&Date.now()-autopilot.lastDigAt>10000){
          autopilot.lastDigAt=Date.now();
          try{ await equipToolFor(b); await bot.lookAt(b.position.offset(0.5,0.5,0.5),true); await bot.dig(b); console.log('autopilot dig ahead',b.name,b.position); }catch(e){ console.log('autopilot dig fail',String(e.message||e)); }
          break;
        }
      }
      autopilot.pathKey=''; // force replan
    }
    if(movementGoal && !['home','goto'].includes(goal.type) && autopilot.history.length>50){
      const xs=autopilot.history.map(h=>h.x), zs=autopilot.history.map(h=>h.z);
      const spanX=Math.max(...xs)-Math.min(...xs), spanZ=Math.max(...zs)-Math.min(...zs);
      if(spanX<18&&spanZ<18&&Date.now()-autopilot.history[0].t>25000){
        autopilot.history=[]; autopilot.exploreAngle+=Math.PI/2;
        autopilot.exploreTarget=clampHomeTarget({x:p.x+Math.cos(autopilot.exploreAngle)*20,y:p.y,z:p.z+Math.sin(autopilot.exploreAngle)*20});
        autopilot.exploreUntil=Date.now()+12000; autopilot.pathKey='';
        apAction('loop-escape','detour waypoint');
      }
    }
    if(autopilot.exploreTarget && Date.now()<autopilot.exploreUntil && ['hunt','follow','home','goto'].includes(goal.type)){
      const detourDist=Math.hypot(p.x-autopilot.exploreTarget.x,p.z-autopilot.exploreTarget.z);
      if(detourDist<=2){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.pathKey=''; }
      else { pathTo(autopilot.exploreTarget,2); if(detourDist<8||Date.now()-autopilot.lastMoveAt>1200) directMoveToward(autopilot.exploreTarget,false); apAction('detour',`${goal.type} detour dist ${detourDist.toFixed(1)}`); return; }
    }
    const doorBlock=bot.findBlock({matching:b=>b.name.endsWith('_door'),maxDistance:2});
    if(doorBlock){ const st=doorBlock.getProperties(); if(st&&st.open===false&&st.half==='lower'){ try{ await bot.activateBlock(doorBlock); apEvent('door-open',`${doorBlock.position}`); }catch(_){} } }
    switch(goal.type){
      case 'idle': clearControls(); try{bot.pathfinder.stop();}catch(_){} apAction('idle','idle'); return;
      case 'skill': apAction('skill',`async skill ${goal.skill||''} running`); return;
      case 'eat': apAction('eat','eat skill running'); return;
      case 'goto': case 'home': {
        const dest=goal.type==='home'?(autopilot.home||goal):goal;
        if(dest.x===undefined){ apAction('idle','no destination'); return; }
        const dist=Math.hypot(p.x-dest.x,p.z-dest.z);
        if(dist<=(goal.type==='home'?3:(goal.range??1.5)) && Math.abs(p.y-dest.y)<4){
          clearControls(); try{bot.pathfinder.stop();}catch(_){}
          apAction('arrived',`arrived ${dest.x},${dest.y},${dest.z}`); apEvent('arrived',`${dest.x},${dest.y},${dest.z}`); completeCurrentTask('arrived'); return;
        }
        pathTo(dest,goal.type==='home'?2:(goal.range??1));
        if(dist<6||Date.now()-autopilot.lastMoveAt>1800) directMoveToward(dest,dist>4);
        apAction(goal.type,`path to ${dest.x},${dest.y},${dest.z} dist ${dist.toFixed(1)}`); return;
      }
      case 'follow': {
        const e=nearestEntity(x=>(goal.names||[]).includes(x.name)||x.username===goal.username);
        if(!e){ apAction('follow','target not visible, explore'); pathTo(autopilot.exploreTarget||{x:p.x+12,y:p.y,z:p.z},2); return; }
        if(e.position.distanceTo(p)>3) directMoveToward(e.position,true); else clearControls();
        apAction('follow',`follow ${e.name}`); return;
      }
      case 'hunt': {
        const huntTi=timeInfo(); const huntHomeDist=autopilot.home?Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z):0;
        const huntHostile=nearestThreat(); const huntHostileDist=huntHostile?huntHostile.position.distanceTo(p):999;
        const recoveryHunt=!!goal.recovery&&!huntTi.night&&huntHostileDist>16&&huntHomeDist<=24;
        const huntLimit=recoveryHunt?24:((bot.health<=10||bot.food<=8)?32:44);
        if(autopilot.home&&(huntTi.night||huntTi.shouldHeadHome||(!recoveryHunt&&(bot.health<=6||bot.food<=4))||huntHomeDist>huntLimit)){
          emergencyController('hunt-safety');
          if(!autopilot.emergency) forceReturnHome(huntTi.night?'night-return':(huntTi.shouldHeadHome?'head-home-before-night':'hunt-safety-return'));
          pathTo(autopilot.home,1); if(Date.now()-autopilot.lastMoveAt>1800) directMoveToward(autopilot.home,true);
          apAction('return-home',`hunt stopped for safety homeDist ${huntHomeDist.toFixed(1)} hp ${bot.health} food ${bot.food}`); return;
        }
        if(!autopilot.huntExploreStartedAt) autopilot.huntExploreStartedAt=Date.now();
        const names=new Set(goal.names||['sheep','pig','cow','chicken']);
        if(!autopilot.equippedForHunt){ autopilot.equippedForHunt=true; equipBest().catch(()=>{}); }
        autopilot.huntIgnore=autopilot.huntIgnore||{};
        const preyRadius=Math.min(huntLimit,goal.searchRadius||huntLimit); const prey=nearestEntity(e=>names.has(e.name)&&e.position.distanceTo(p)<=48&&(!autopilot.home||Math.hypot(e.position.x-autopilot.home.x,e.position.z-autopilot.home.z)<=preyRadius)&&!(autopilot.huntIgnore[e.id]>Date.now()));
        if(prey){
          autopilot.huntExploreStartedAt=Date.now();
          const dist=prey.position.distanceTo(p);
          // velocity prediction
          const now=Date.now();
          if(autopilot.huntPreyId===prey.id&&autopilot.huntPreyPos&&now>autopilot.huntPreyAt){
            const dt=(now-autopilot.huntPreyAt)/1000;
            autopilot.huntVel={x:(prey.position.x-autopilot.huntPreyPos.x)/dt,z:(prey.position.z-autopilot.huntPreyPos.z)/dt};
          } else { autopilot.huntVel={x:0,z:0}; autopilot.huntStuck=0; }
          autopilot.huntPreyId=prey.id; autopilot.huntPreyPos=prey.position.clone(); autopilot.huntPreyAt=now;
          autopilot.lastPreyPos=prey.position.clone();
          const vel=autopilot.huntVel||{x:0,z:0};
          const lead=Math.min(1.8,dist/5.5); // predict prey movement, cut ahead
          let tx=prey.position.x+vel.x*lead, tz=prey.position.z+vel.z*lead;
          // remembered avoidance angle
          if(autopilot.huntAvoidUntil&&now<autopilot.huntAvoidUntil){
            const ang=Math.atan2(tz-p.z,tx-p.x)+(autopilot.huntAvoidAngle||0.9);
            tx=p.x+Math.cos(ang)*Math.max(4,dist); tz=p.z+Math.sin(ang)*Math.max(4,dist);
          }
          // hazard ahead: lava/water/deep drop -> detour, do not chase over cliff
          const stepX=p.x+Math.sign(tx-p.x)*1.5, stepZ=p.z+Math.sign(tz-p.z)*1.5;
          let hazard=false, floorY=null;
          for(let dy=1;dy>=-6;dy--){ const b=bot.blockAt(new Vec3(Math.floor(stepX),Math.floor(p.y)+dy,Math.floor(stepZ))); if(b&&b.boundingBox==='block'){ floorY=Math.floor(p.y)+dy; if(b.name==='lava') hazard=true; break; } if(b&&(b.name==='lava'||b.name==='water')) hazard=true; }
          if(floorY===null||p.y-floorY>5) hazard=true;
          // stuck detection 0.5s
          if(!autopilot.huntLastPos||now-autopilot.huntLastAt>=500){
            const moved=autopilot.huntLastPos?Math.hypot(p.x-autopilot.huntLastPos.x,p.z-autopilot.huntLastPos.z):99;
            if(autopilot.huntLastPos&&moved<0.15&&dist>3.2){
              autopilot.huntStuck=(autopilot.huntStuck||0)+1;
              apEvent('hunt-stuck',`count ${autopilot.huntStuck} prey ${prey.name} dist ${dist.toFixed(1)}`);
              autopilot.huntAvoidAngle=(autopilot.huntStuck%2?0.9:-0.9); autopilot.huntAvoidUntil=now+2500;
              autopilot.strafeDir*=-1; autopilot.strafeUntil=now+900;
              clearHeadObstacles('hunt-stuck').catch(()=>{});
              // dig leaves/log/head block ahead
              const dx=Math.sign(tx-p.x),dz=Math.sign(tz-p.z);
              for(const [ox,oy,oz] of [[dx,1,dz],[dx,0,dz],[0,1,dz],[dx,1,0]]){
                if(!ox&&!oz) continue;
                const b=bot.blockAt(base.offset(ox,oy,oz));
                if(b&&b.boundingBox==='block'&&!isProtectedBlock(b)&&(b.name.endsWith('_leaves'))){
                  equipToolFor(b).then(()=>bot.dig(b)).catch(()=>{}); break;
                }
              }
              if(autopilot.huntStuck>=8){ autopilot.huntIgnore[prey.id]=now+180000; autopilot.blacklist.push({x:Math.floor(prey.position.x),z:Math.floor(prey.position.z),until:now+180000,reason:'prey-unreachable'}); autopilot.huntStuck=0; apEvent('hunt-ignore',`${prey.name} unreachable; alternate target for 180s`); }
            } else if(moved>=0.15) autopilot.huntStuck=0;
            autopilot.huntLastPos=p.clone(); autopilot.huntLastAt=now;
          }
          try{bot.pathfinder.stop();}catch(_){}
          smoothLookYaw(Math.atan2(-(tx-p.x),-(tz-p.z)));
          if(dist<=3.2){
            bot.setControlState('forward',dist>1.8); bot.setControlState('sprint',false);
            bot.setControlState('jump',bot.entity.onGround&&needsJumpAhead(tx-p.x,tz-p.z));
            if(now-autopilot.lastAttackAt>=620){ bot.attack(prey); autopilot.lastAttackAt=now; apEvent('hunt-hit',`${prey.name} dist ${dist.toFixed(1)}`); }
          } else if((computeLidar().summary.frontLeafDist??99)<3.5&&dist>3.2){
            const side=computeLidar().summary.clearerSide==='left'?1:-1;
            const ang=Math.atan2(tz-p.z,tx-p.x)+side*1.1;
            directMoveToward(clampHomeTarget({x:p.x+Math.cos(ang)*10,y:p.y,z:p.z+Math.sin(ang)*10},huntLimit),false);
            bot.setControlState('jump',bot.entity.onGround);
            apEvent('lidar-leaf-avoid',`frontLeaf ${computeLidar().summary.frontLeafDist} side ${computeLidar().summary.clearerSide}`);
            apAction('hunt',`lidar leaf avoid prey ${prey.name} dist ${dist.toFixed(1)}`); return;
          } else if(hazard){
            // detour sideways instead of cliff/water/lava
            const ang=Math.atan2(tz-p.z,tx-p.x)+ (autopilot.strafeDir>0?1.2:-1.2);
            directMoveToward(clampHomeTarget({x:p.x+Math.cos(ang)*10,y:p.y,z:p.z+Math.sin(ang)*10},huntLimit),false);
            apAction('hunt',`hazard detour prey ${prey.name} dist ${dist.toFixed(1)}`); return;
          } else {
            directMoveToward({x:tx,y:prey.position.y,z:tz},dist>4&&bot.food>8&&bot.health>10);
          }
          apAction('hunt',`chase ${prey.name} dist ${dist.toFixed(1)} stuck ${autopilot.huntStuck||0}`); return;
        }
        const drop=nearestEntity(e=>e.name==='item'&&e.position.distanceTo(p)<14&&Math.abs(e.position.y-p.y)<=2.5&&!(autopilot.dropIgnoreUntil>Date.now()));
        if(drop){
          if(!autopilot.dropSince||autopilot.dropId!==drop.id){autopilot.dropId=drop.id;autopilot.dropSince=Date.now();autopilot.dropStartDist=drop.position.distanceTo(p);}
          if(Date.now()-autopilot.dropSince>3000){ autopilot.dropIgnoreUntil=Date.now()+60000; autopilot.dropSince=null; apEvent('drop-ignore','unreachable drop ignored 60s'); }
          else { autopilot.huntExploreStartedAt=Date.now(); directMoveToward(drop.position,bot.food>8); apAction('hunt','pickup drop direct'); return; }
        }
        const noPreyLimitMs=(bot.health<=10||bot.food<=8)?75000:120000;
        if(Date.now()-(autopilot.huntExploreStartedAt||Date.now())>noPreyLimitMs){
          const curTask=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId);
          apEvent('hunt-explore-timeout',`no prey ${Math.round(noPreyLimitMs/1000)}s homeDist ${huntHomeDist.toFixed(1)}`);
          if(curTask) cancelExecutionTask(curTask,'timeout:no-prey-explore',{select:false});
          autopilot.huntExploreStartedAt=null;
          forceReturnHome('timeout-return');
          pathTo(autopilot.home,1); apAction('return-home','hunt explore timeout; return home'); return;
        }
        // lost prey: search around last position, never stand still
        const center=autopilot.lastPreyPos||autopilot.home||p;
        if(!autopilot.exploreTarget||Date.now()>autopilot.exploreUntil||Math.hypot(p.x-autopilot.exploreTarget.x,p.z-autopilot.exploreTarget.z)<3){
          // choose open ground (plains) over dense forest: score 8 directions
          let best=null;
          const avoidSectors=(autopilot.memory.avoidSectors||[]).filter(x=>x.until>Date.now());
          for(let k=0;k<8;k++){
            const ang=autopilot.exploreAngle+0.8+k*0.785;
            if(autopilot.home&&avoidSectors.some(x=>Math.abs(((ang-x.angle+Math.PI*3)%(Math.PI*2))-Math.PI)<0.7)) continue;
            const ex=center.x+Math.cos(ang)*40, ez=center.z+Math.sin(ang)*40;
            const vc=voxelCell(Math.floor(ex),Math.floor(ez),p.y);
            if(!vc||vc.water) continue;
            let leaves=0,logs=0,grass=0;
            for(let dx=-6;dx<=6;dx+=3)for(let dz=-6;dz<=6;dz+=3)for(let dy=-2;dy<=4;dy++){
              const b=bot.blockAt(new Vec3(Math.floor(ex)+dx,Math.floor(p.y)+dy,Math.floor(ez)+dz));
              if(!b) continue;
              if(b.name.endsWith("_leaves")) leaves++;
              else if(b.name.endsWith("_log")) logs++;
              else if(b.name==="grass_block") grass++;
              else if(b.name==="water") leaves+=3;
            }
            const score=grass*3-leaves*2-logs*4-(vc.cost||0);
            if(!best||score>best.score) best={ang,ex,ez,score};
          }
          if(best){ autopilot.exploreAngle=best.ang; }
          let ex=best?best.ex:center.x+Math.cos(autopilot.exploreAngle+=0.8)*40;
          let ez=best?best.ez:center.z+Math.sin(autopilot.exploreAngle)*40;
          if(autopilot.home){
            let maxR=Math.min(huntLimit,goal.searchRadius||huntLimit); if(timeInfo().secToNight<240) maxR=Math.min(maxR,32);
            const dxh=ex-autopilot.home.x, dzh=ez-autopilot.home.z, dh=Math.hypot(dxh,dzh);
            if(dh>maxR){ ex=autopilot.home.x+dxh/dh*maxR; ez=autopilot.home.z+dzh/dh*maxR; }
          }
          apEvent("explore-open",best?`score ${best.score} target ${Math.round(ex)},${Math.round(ez)}`:"no open target");
          autopilot.exploreTarget={x:ex,y:p.y,z:ez};
          autopilot.exploreUntil=Date.now()+25000; autopilot.pathKey='';
        }
        autopilot.exploreTarget=clampHomeTarget(autopilot.exploreTarget,huntLimit);
        directMoveToward(autopilot.exploreTarget,false);
        apAction('hunt-explore',`search prey around last pos radius ${huntLimit} noPreySec ${Math.round((Date.now()-autopilot.huntExploreStartedAt)/1000)}`); return;
      }
      default: apAction('idle',`unknown goal ${goal.type}`); return;
    }
  } catch(e){ console.log('autopilot tick error',String(e.message||e)); }
  finally{ autopilot.ticking=false; }
}
setInterval(()=>{ autopilotTick(); },100);


// ===== Layered loops, events, tasks, persistence =====
function apEvent(type,detail){
  const ev={t:Date.now(),type,detail:String(detail||''),position:bot.entity?.position?{x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z}:null,hp:bot.health,food:bot.food};
  autopilot.events.push(ev); autopilot.events=autopilot.events.slice(-50);
  console.log('event',type,detail);
  saveAutopilotState();
}
function saveAutopilotState(){
  if(cfg.idleOnly) return;
  try{
    const activeTasks=autopilot.tasks.filter(t=>['running','paused','pending','deferred'].includes(t.status));
    const finishedTasks=autopilot.tasks.filter(t=>!['running','paused','pending','deferred'].includes(t.status)).slice(-80);
    const tasks=[...finishedTasks,...activeTasks].sort((a,b)=>a.id-b.id);
    const skills=autopilot.skills.slice(-50);
    fs.writeFileSync('autopilot_state.json',JSON.stringify({home:autopilot.home,bed:autopilot.bed,goal:autopilot.goal,tasks,nextTaskId:autopilot.nextTaskId,currentTaskId:autopilot.currentTaskId,memory:autopilot.memory,skills,nextSkillId:autopilot.nextSkillId,dayPlan:autopilot.dayPlan,inventory:invSummary(),position:bot.entity?.position,events:autopilot.events.slice(-20),blacklist:autopilot.blacklist,emergency:autopilot.emergency,savedAt:Date.now()},null,2));
  }catch(e){ console.log('save state fail',String(e.message||e)); }
}
function loadAutopilotState(){
  if(cfg.idleOnly){
    autopilot.goal={type:'idle'}; autopilot.home=null; autopilot.bed=null;
    autopilot.tasks=[]; autopilot.currentTaskId=null; autopilot.exploreTarget=null;
    console.log('idle-only mode: test autopilot state not loaded');
    return;
  }
  try{
    const st=JSON.parse(fs.readFileSync('autopilot_state.json','utf8'));
    autopilot.home=st.home||autopilot.home; autopilot.bed=st.bed||autopilot.bed; if(st.memory) autopilot.memory={...autopilot.memory,...st.memory};
    autopilot.tasks=st.tasks||[]; autopilot.nextTaskId=st.nextTaskId||1; autopilot.currentTaskId=null;
    autopilot.skills=st.skills||[]; autopilot.nextSkillId=st.nextSkillId||(Math.max(0,...autopilot.skills.map(x=>x.id||0))+1);
    autopilot.blacklist=(st.blacklist||[]).filter(x=>x.until>Date.now());
    ensureRetryState();
    for(const rec of Object.values(autopilot.memory.retry.cooldowns||{})){
      if(/hp-critical|food-critical/.test(rec.reason||'')&&rec.class!=='critical'){
        rec.class='critical'; rec.cooldownMs=60000; rec.retryAt=Math.min(rec.retryAt||0,(rec.updatedAt||Date.now())+60000);
        rec.nextParams={...(rec.nextParams||{}),count:1,searchRadius:24,nearHomeOnly:true,recovery:true};
      }
    }
    // Restart/respawn must not inherit stale hunt/explore/work executions.
    let discarded=0;
    for(const sk of autopilot.skills) if(sk.status==='running'){ sk.status='cancelled'; sk.reason='discarded-on-restart'; sk.endReason=sk.reason; sk.endedAt=Date.now(); sk.actualDurationMs=sk.startedAt?sk.endedAt-sk.startedAt:null; discarded++; }
    for(const task of autopilot.tasks) if(['running','paused','pending','deferred'].includes(task.status)){ task.status='failed'; task.reason='discarded-on-restart'; task.endReason=task.reason; task.endedAt=Date.now(); task.actualDurationMs=task.startedAt?task.endedAt-task.startedAt:null; discarded++; }
    autopilot.goal={type:'idle'}; autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.history=[]; autopilot.emergency=null;
    if(autopilot.memory.intervention) autopilot.memory.intervention.holdLevel=3;
    console.log('loaded autopilot state',JSON.stringify({home:autopilot.home,bed:autopilot.bed,goal:autopilot.goal,tasks:autopilot.tasks.length,discardedExecutions:discarded,retryCooldowns:Object.keys(autopilot.memory.retry.cooldowns||{}).length}));
  }catch(_){ console.log('no autopilot state file'); }
}
function addTask(type,params={},priority=5,timeoutMs=null,opts={}){
  const skillName=opts.skillName||params.skillName||null;
  const cleanParams={...params}; delete cleanParams.skillName;
  const id=autopilot.nextTaskId++;
  const timeout=timeoutMs||defaultTimeoutMs(skillName,type,cleanParams);
  const task={id,type,params:cleanParams,status:'pending',priority,timeoutMs:timeout,deadline:Date.now()+timeout,
    retries:0,maxRetries:type==='home'?1:0,reason:null,createdAt:Date.now(),startedAt:null,endedAt:null,
    skillId:opts.skillId||null,...makeExecutionFields('task',id,skillName,type,cleanParams)};
  task.skillName=skillName;
  const safe=isSafeTask(task);
  if(!safe&&(autopilot.emergency?.active||returnInProgress())&&!opts.force){
    task.status='deferred'; task.reason='deferred: emergency/return in progress'; task.deferredAt=Date.now(); task.deferredExpiresAt=Date.now()+120000;
  }
  autopilot.tasks.push(task); apEvent('task-added',`${task.id} ${type}${skillName?'/'+skillName:''} status=${task.status}`);
  if(task.status==='pending') selectTask();
  saveAutopilotState();
  return task;
}
function selectTask(){
  expirePausedAndDeferred();
  const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId&&t.status==='running');
  const pausedSafe=emergencyReasonsForState(liveEmergencyState()).length===0;
  const candidates=autopilot.tasks.filter(t=>(t.status==='pending'||(t.status==='paused'&&pausedSafe))&&(!autopilot.emergency?.active||isSafeTask(t))&&(!returnInProgress()||isSafeTask(t)||t===cur))
    .sort((a,b)=>(isSafeTask(b)-isSafeTask(a))||b.priority-a.priority||a.id-b.id);
  const pending=candidates[0];
  if(cur&&pending&&pending!==cur&&(cur.type==='idle'||pending.priority>cur.priority)){
    cancelExecutionTask(cur,'preempted by higher priority task',{select:false});
  } else if(cur) { syncGoalFromTask(cur); return cur; }
  const next=candidates.find(t=>['pending','paused'].includes(t.status));
  if(next){
    const now=Date.now();
    if(next.status==='paused'&&next.pausedAt&&next.deadline) next.deadline+=now-next.pausedAt;
    else next.deadline=now+(next.timeoutMs||defaultTimeoutMs(next.skillName,next.type,next.params));
    next.status='running'; next.reason=null; next.startedAt=next.startedAt||now; next.lastStartedAt=now;
    next.startConditions=executionStartSnapshot();
    autopilot.taskStartedAt=now; autopilot.currentTaskId=next.id; syncGoalFromTask(next); autopilot.pathKey='';
    apEvent('task-started',`${next.id} ${next.type}${next.skillName?'/'+next.skillName:''}`);
    saveAutopilotState();
  }
  return next||null;
}
function completeCurrentTask(reason='done'){
  const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId);
  if(cur) finishExecutionTask(cur,'completed',reason,{select:true});
  else { autopilot.currentTaskId=null; autopilot.goal={type:'idle'}; selectTask(); }
  // Hunger recovery only in safe daytime near home; never start hunt at night/during return.
  try{
    const ti=timeInfo(), dg=dangerInfo();
    const homeDist=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):999;
    if(bot.food!==undefined&&bot.food<=10&&Date.now()-(autopilot.lastEatAt||0)>8000){
      autopilot.lastEatAt=Date.now();
      eatBest().then(r=>{
        if(!r.ok&&!ti.night&&!ti.shouldHeadHome&&dg.score<45&&homeDist<=28&&!autopilot.emergency&&!returnInProgress()){
          const retry=retryInfo('hunt_food');
          if(!retry?.active&&!autopilot.tasks.some(t=>['pending','paused','running','deferred'].includes(t.status)&&executionKeyForTask(t)==='hunt_food')){
            apEvent('hunger-guard','food '+bot.food+' no food, near-home hunt');
            runSkill('hunt_food',{count:bot.food<=4?1:2,searchRadius:24,nearHomeOnly:true,recovery:true});
          }
        }
      }).catch(()=>{});
    }
  }catch(_){}
  saveAutopilotState();
}
function pauseCurrentTask(reason){
  const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId&&t.status==='running');
  if(!cur||isSafeTask(cur)) return null;
  const danger=/flee|night|danger|head-home|lava|hostile/.test(reason||'');
  if(!danger&&Date.now()-(autopilot.taskStartedAt||0)<20000) return null;
  cur.status='paused'; cur.reason=reason; cur.pauseReason=reason; cur.pausedAt=Date.now();
  cur.pauseExpiresAt=Date.now()+(danger?60000:120000);
  cur.fallbackAction='go_home';
  apEvent('task-paused',`${cur.id} ${reason} expiresSec=${Math.round((cur.pauseExpiresAt-Date.now())/1000)}`);
  saveAutopilotState();
  return cur;
}
function resumePausedTask(){
  expirePausedAndDeferred();
  if(autopilot.emergency?.active||returnInProgress()) return null;
  const st=liveEmergencyState();
  if(emergencyReasonsForState(st).length) return null;
  const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId&&t.status==='paused')||
    autopilot.tasks.filter(t=>t.status==='paused').sort((a,b)=>b.priority-a.priority||a.id-b.id)[0];
  if(cur){
    const now=Date.now();
    if(cur.pausedAt&&cur.deadline) cur.deadline+=now-cur.pausedAt;
    cur.status='running'; cur.reason=null; cur.pauseReason=null; cur.pausedAt=null; cur.pauseExpiresAt=null;
    autopilot.currentTaskId=cur.id; autopilot.taskStartedAt=now; syncGoalFromTask(cur); autopilot.pathKey='';
    apEvent('task-resumed',`${cur.id} ${cur.type}${cur.skillName?'/'+cur.skillName:''}`);
    saveAutopilotState();
    return cur;
  }
  return selectTask();
}
function forceReturnHome(reason='safety-return',opts={}){
  if(!autopilot.home||!bot.entity?.position) return null;
  const homeDist=Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z);
  const action=opts.action||(timeInfo().night&&homeDist<=3.5&&autopilot.bed?'sleep':'return-home');
  cancelNonSafeExecutions(reason,{scheduleRetry:true});
  if(homeDist<=3.5&&action!=='sleep'){
    autopilot.currentTaskId=null; autopilot.goal={type:'idle',emergency:action}; autopilot.pathKey='';
    clearControls(); try{bot.pathfinder.stop();}catch(_){}
    if(!autopilot.emergency) autopilot.emergency={active:true,reasons:[reason],action:'wait-home',startedAt:Date.now(),updatedAt:Date.now()};
    saveAutopilotState();
    return null;
  }
  let homeTask=autopilot.tasks.find(t=>t.type==='home'&&['pending','paused','running'].includes(t.status));
  if(!homeTask){
    homeTask=addTask('home',{},100,defaultTimeoutMs(action==='sleep'?'sleep':'go_home','home',{}),{skillName:action==='sleep'?'sleep':'go_home',force:true});
  } else {
    homeTask.priority=Math.max(homeTask.priority||0,100);
    homeTask.skillName=action==='sleep'?'sleep':(homeTask.skillName||'go_home');
    if(homeTask.status!=='running'){
      homeTask.status='running'; homeTask.reason=null; homeTask.startedAt=homeTask.startedAt||Date.now(); homeTask.deadline=Date.now()+(homeTask.timeoutMs||defaultTimeoutMs(homeTask.skillName,'home',{}));
    }
    autopilot.currentTaskId=homeTask.id;
  }
  for(const t of [...autopilot.tasks]) if(t!==homeTask&&['running','paused'].includes(t.status)) cancelExecutionTask(t,'preempted by emergency return',{select:false,scheduleRetry:false});
  if(homeTask.status!=='running'){ homeTask.status='running'; homeTask.reason=null; homeTask.startedAt=homeTask.startedAt||Date.now(); homeTask.deadline=Date.now()+(homeTask.timeoutMs||defaultTimeoutMs(homeTask.skillName,'home',{})); }
  autopilot.currentTaskId=homeTask.id;
  syncGoalFromTask(homeTask); autopilot.pathKey='';
  if(!opts.preserveDetour||Date.now()>=(autopilot.exploreUntil||0)){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; }
  if(!autopilot.emergency) autopilot.emergency={active:true,reasons:[reason],action,startedAt:Date.now(),updatedAt:Date.now()};
  else { autopilot.emergency.action=action; autopilot.emergency.updatedAt=Date.now(); }
  saveAutopilotState();
  return homeTask;
}
// Flee direction: evaluate candidate angles with LiDAR/cost, ban stuck directions
const fleeState={banned:[],lastPos:null,lastAt:0,angle:null};
function fleeDirection(hostile){
  const p=bot.entity.position, now=Date.now();
  // stuck detection: fleeing but horizontal movement <0.3 in 0.8s -> ban current angle
  if(fleeState.lastPos&&fleeState.angle!==null&&now-fleeState.lastAt>=800){
    const moved=Math.hypot(p.x-fleeState.lastPos.x,p.z-fleeState.lastPos.z);
    if(moved<0.3){ fleeState.banned.push({angle:fleeState.angle,until:now+15000});
      apEvent('flee-stuck',`banned angle ${fleeState.angle.toFixed(2)} moved ${moved.toFixed(2)}`); }
    fleeState.lastPos=p.clone(); fleeState.lastAt=now;
  }
  if(!fleeState.lastPos){ fleeState.lastPos=p.clone(); fleeState.lastAt=now; }
  fleeState.banned=fleeState.banned.filter(b=>b.until>now);
  const baseAng=Math.atan2(p.z-hostile.position.z,p.x-hostile.position.x);
  const lidar=computeLidar();
  let best=null;
  for(const off of [0,0.52,-0.52,1.05,-1.05,1.57,-1.57,2.09,-2.09]){
    const ang=baseAng+off;
    if(fleeState.banned.some(b=>Math.abs(((ang-b.angle+Math.PI*3)%(Math.PI*2))-Math.PI)<0.85)) continue;
    const dx=Math.cos(ang),dz=Math.sin(ang);
    let score=Math.cos(off)*10; // prefer away from hostile
    // home bias
    if(autopilot.home){ const hx=autopilot.home.x-p.x,hz=autopilot.home.z-p.z,hl=Math.hypot(hx,hz)||1;
      score+=((dx*hx+dz*hz)/hl)*((bot.food<=6||bot.health<=6)?14:4); }
    // obstacle cost along ray 1..6 blocks from lidar points
    for(const pt of lidar.points){
      if(pt.y<p.y-0.5||pt.y>p.y+2.5) continue;
      const rx=pt.x-p.x,rz=pt.z-p.z,along=rx*dx+rz*dz,side=Math.abs(rx*dz-rz*dx);
      if(along>0.5&&along<7&&side<1.2){
        score-= pt.kind==='lava'?100: pt.kind==='water'?25: pt.kind==='leaves'?8: pt.kind==='log'?15:12;
      }
    }
    // cliff check at 3 blocks ahead: no floor within 3 down = penalty
    const ax=Math.floor(p.x+dx*3),az=Math.floor(p.z+dz*3); let floor=false;
    for(let y=Math.floor(p.y);y>=Math.floor(p.y)-3;y--){ const n=blockName(new Vec3(ax,y,az)); if(isSolid(n)||n==='water'){floor=true;break;} if(n==='lava'){score-=100;floor=true;break;} }
    if(!floor) score-=40;
    if(!best||score>best.score) best={ang,score,off};
  }
  if(!best) best={ang:baseAng+Math.PI/2,score:-999,off:1.57};
  fleeState.angle=best.ang;
  return {dest:new Vec3(p.x+Math.cos(best.ang)*14,p.y,p.z+Math.sin(best.ang)*14),off:best.off,score:best.score};
}


function nearestShore(p){
  let best=null;
  for(let dx=-24;dx<=24;dx+=2)for(let dz=-24;dz<=24;dz+=2){
    for(let dy=2;dy>=-3;dy--){
      const pos=new Vec3(Math.floor(p.x)+dx,Math.floor(p.y)+dy,Math.floor(p.z)+dz);
      const b=bot.blockAt(pos), above=bot.blockAt(pos.offset(0,1,0));
      if(b&&["grass_block","dirt","sand","gravel","stone","podzol","coarse_dirt"].includes(b.name)&&above&&above.name==="air"){
        const d=Math.hypot(dx,dz); if(!best||d<best.d) best={x:pos.x+0.5,y:pos.y+1,z:pos.z+0.5,d};
        break;
      }
    }
  }
  return best;
}

// Reflex loop 75ms: flee, lava/water/fall, attack range, HP drop event
setInterval(()=>{
  if(cfg.idleOnly) return;
  if(autopilot.reflexBusy||!bot.entity?.position||autopilot.manualBusy>0||Date.now()<(autopilot.manualHoldUntil||0)||bot.isSleeping) return;
  const p=bot.entity.position, base=p.floored();
  if(autopilot.lastHp!==null&&bot.health<autopilot.lastHp-0.5) apEvent('hp-drop',`${autopilot.lastHp} -> ${bot.health}`);
  autopilot.lastHp=bot.health;
  const feet=blockName(base), head=blockName(base.offset(0,1,0)), below=blockName(base.offset(0,-1,0));
  const hostile=nearestThreat();
  const hd=hostile?hostile.position.distanceTo(p):999;
  const atHome2=autopilot.home&&p.distanceTo(new Vec3(autopilot.home.x,autopilot.home.y,autopilot.home.z))<4;
  if(hostile&&hd<=((hostile.name==='skeleton'||hostile.name==='pillager'||hostile.name==='stray')?12:12)&&autopilot.goal.type!=='fight'&&!(atHome2&&hd>6)){
    autopilot.reflexUntil=Date.now()+400; if(bot.health<=10) emergencyController('reflex-hostile-low-hp'); else pauseCurrentTask('flee-hostile');
    try{bot.pathfinder.stop();}catch(_){}
    const fd=fleeDirection(hostile); directMoveToward(fd.dest,true);
    if(autopilot.status!=='flee-hostile') apEvent('hostile-close',`${hostile.name} dist ${hd.toFixed(1)} fleeOff ${fd.off.toFixed(2)}`);
    apAction('flee-hostile',`flee ${hostile.name} dist ${hd.toFixed(1)} off ${fd.off.toFixed(2)} score ${fd.score.toFixed(0)}`); return;
  }
  if(feet==='lava'||head==='lava'||below==='lava'||feet==='water'||head==='water'||(bot.oxygenLevel!==undefined&&bot.oxygenLevel<15)){
    autopilot.reflexUntil=Date.now()+250;
    const now=Date.now();
    if(!autopilot.shoreTarget||now-(autopilot.shoreAt||0)>1000){ autopilot.shoreTarget=nearestShore(p); autopilot.shoreAt=now; }
    let dest=autopilot.shoreTarget||autopilot.home||{x:p.x+8,y:p.y+1,z:p.z};
    if(!autopilot.swimLastPos||now-(autopilot.swimLastAt||0)>=2000){
      const moved=autopilot.swimLastPos?Math.hypot(p.x-autopilot.swimLastPos.x,p.z-autopilot.swimLastPos.z):99;
      if(autopilot.swimLastPos&&moved<0.2){
        autopilot.swimEscapeUntil=now+3000;
        autopilot.swimEscapeAngle=Math.atan2(dest.z-p.z,dest.x-p.x)+((autopilot.swimEscapeDir=(autopilot.swimEscapeDir||1)*-1)*1.05);
        apEvent('swim-stuck-escape',`moved ${moved.toFixed(2)} angle ${autopilot.swimEscapeAngle.toFixed(2)}`);
      }
      autopilot.swimLastPos=p.clone(); autopilot.swimLastAt=now;
    }
    if(now<(autopilot.swimEscapeUntil||0)) dest={x:p.x+Math.cos(autopilot.swimEscapeAngle)*12,y:p.y+1,z:p.z+Math.sin(autopilot.swimEscapeAngle)*12};
    directMoveToward(dest,true); bot.setControlState('jump',true);
    apAction(feet==='lava'?'flee-lava':'swim',`reflex escape to ${Math.round(dest.x)},${Math.round(dest.z)}`); return;
  }
  if(bot.entity.velocity&&bot.entity.velocity.y<-0.55&&!bot.entity.onGround){
    autopilot.reflexUntil=Date.now()+250; bot.setControlState('sneak',true);
    const dest=autopilot.home||p; directMoveToward(dest,true);
    apAction('fall','fall mitigation toward home'); return;
  }
  if(autopilot.goal.type==='hunt'){
    const names=new Set(autopilot.goal.names||[]);
    const prey=nearestEntity(e=>names.has(e.name)&&e.position.distanceTo(p)<=3.2);
    if(prey&&Date.now()-autopilot.lastAttackAt>=620){ bot.attack(prey); autopilot.lastAttackAt=Date.now(); apAction('hunt',`reflex attack ${prey.name}`); }
  }
  if(autopilot.status==='flee-hostile'&&hd>14) resumePausedTask();
},75);
// Planning loop 1s: emergency control, expiry, consistency, timeout, progress
setInterval(()=>{
  if(cfg.idleOnly || !bot.entity?.position || bot.health===undefined) return;
  const p=bot.entity.position;
  const night=bot.time&&bot.time.timeOfDay>=12500&&bot.time.timeOfDay<23500;
  if(autopilot.wasNight&&!night){
    expirePausedAndDeferred('dawn');
    const retry=ensureRetryState();
    for(const [skill,rec] of Object.entries(retry.cooldowns)) if(rec.class==='night'&&rec.retryAt>Date.now()){ rec.retryAt=Date.now(); }
    autopilot.emergency=null;
    apEvent('dawn','paused tasks discarded; night retry cooldowns released');
  }
  autopilot.wasNight=!!night;
  validateExecutionConsistency();
  const emergency=emergencyController('planning');
  const ti=timeInfo(), dg=dangerInfo();
  if(emergency&&Date.now()-(autopilot.lastDangerEventAt||0)>15000){
    autopilot.lastDangerEventAt=Date.now();
    apEvent('danger-interrupt',`reasons ${emergency.reasons.join(',')} score ${dg.score} ${dg.reasons.join(',')} secToNight ${ti.secToNight} eta ${ti.homeEtaSec} action ${emergency.action}`);
  }
  if(!emergency) resumePausedTask();
  // Skill deadlines also cancel async work; task deadline is the unified execution deadline.
  for(const sk of [...autopilot.skills]){
    if(sk.status==='running'&&Date.now()>sk.deadline){
      cancelExecutionSkill(sk,'timeout:skill-deadline',{select:true});
      recordFailure('task-failed',sk.name+' timeout');
      if(!isSafeSkill(sk.name)&&autopilot.home&&Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)>3.5) forceReturnHome('timeout-return');
    }
  }
  const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId&&t.status==='running');
  if(cur&&Date.now()>cur.deadline){
    if(cur.type==='home'&&cur.retries<cur.maxRetries){
      cur.retries++; cur.deadline=Date.now()+120000; autopilot.pathKey='';
      autopilot.blacklist.push({x:Math.floor(p.x),z:Math.floor(p.z),until:Date.now()+120000,reason:'home-timeout-route'});
      apEvent('task-retry',`${cur.id} home retry ${cur.retries} alternate route blacklist current cell`);
    } else {
      const key=executionKeyForTask(cur);
      cancelExecutionTask(cur,'timeout:execution-deadline',{select:true});
      recordFailure('task-failed',key+' timeout');
      if(!isSafeTask(cur)&&autopilot.home&&Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)>3.5) forceReturnHome('timeout-return');
    }
  }
  // progress toward goal every ~2s
  const dest=autopilot.goal.x!==undefined?autopilot.goal:(autopilot.goal.type==='home'?autopilot.home:null);
  if(dest&&['goto','home'].includes(autopilot.goal.type)){
    const dist=Math.hypot(p.x-dest.x,p.z-dest.z);
    if(autopilot.lastGoalDist===null||dist<autopilot.lastGoalDist-0.5){ autopilot.lastGoalDist=dist; autopilot.lastProgressAt=Date.now(); autopilot.escalation=0; }
    else if(Date.now()-autopilot.lastProgressAt>2000){
      autopilot.lastProgressAt=Date.now(); autopilot.escalation=Math.min(5,autopilot.escalation+1);
      apEvent('stuck-escalation',`level ${autopilot.escalation} dist ${dist.toFixed(1)}`);
      if(autopilot.escalation===1){ autopilot.strafeDir*=-1; autopilot.strafeUntil=Date.now()+1200; }
      if(autopilot.escalation===2){ bot.setControlState('jump',true); directMoveToward(dest,true); }
      if(autopilot.escalation===3){ clearHeadObstacles('planning-stuck').catch(()=>{}); }
      if(autopilot.escalation===4){
        const chosen=chooseReturnDetour(dest);
        autopilot.exploreTarget=chosen?chosen.dest:clampHomeTarget({x:p.x-12,y:p.y,z:p.z-12},44);
        autopilot.exploreUntil=Date.now()+20000; autopilot.lastReturnDetourAt=Date.now(); directMoveToward(autopilot.exploreTarget,false); autopilot.pathKey='';
        apEvent('return-detour',`escalation4 detour ${Math.round(autopilot.exploreTarget.x)},${Math.round(autopilot.exploreTarget.z)} planLen=${chosen?.planLen??'?'}`);
      }
      if(autopilot.escalation>=5){ autopilot.blacklist.push({x:Math.floor(p.x),z:Math.floor(p.z),until:Date.now()+120000}); apEvent('blacklist',`${Math.floor(p.x)},${Math.floor(p.z)}`); recordFailure('stuck','escalation5'); autopilot.pathKey=''; autopilot.escalation=0; }
    }
  }
  // event-driven replan, only when no emergency/return is active
  if(!autopilot.emergency&&!returnInProgress()){
    const bp=bedPlan();
    const sheepNear=!!nearestEntity(e=>e.name==='sheep'&&e.position.distanceTo(p)<=24);
    const woolNow=woolCount(invMap());
    const evt=(!night&&ti.secToNight<180&&!autopilot.bed)?'sunset_near':(dg.score>=70?'danger':(sheepNear&&!autopilot.bed?'sheep_found':(woolNow>=3&&!autopilot.bed?'wool_ready':null)));
    if(evt&&evt!==autopilot.lastDecisionEvent){ autopilot.lastDecisionEvent=evt; decisionLog('replan:'+evt,{bedPlan:bp});
      if(evt==='wool_ready') runSkill('make_bed',{});
      if(evt==='sunset_near'&&!bp.feasible&&autopilot.goal.type==='hunt') emergencyController('sunset-shelter');
    }
  }
  // Manual-busy watchdog: do not blindly reset while a live async skill owns it.
  const runningAsync=autopilot.skills.some(sk=>sk.status==='running'&&sk.async&&!sk.manualBusyReleased);
  if(autopilot.manualBusy>0&&!runningAsync&&Date.now()-(autopilot.manualBusySince||0)>180000){ autopilot.manualBusy=0; apEvent('manual-busy-reset','watchdog no running async skill'); }
  if(autopilot.manualBusy>0 && !autopilot.manualBusySince) autopilot.manualBusySince=Date.now(); if(!autopilot.manualBusy) autopilot.manualBusySince=0;
  // prune finished history in memory
  if(autopilot.tasks.length>160){ const active=autopilot.tasks.filter(t=>['running','paused','pending','deferred'].includes(t.status)); const done=autopilot.tasks.filter(t=>!active.includes(t)).slice(-100); autopilot.tasks=[...done,...active].sort((a,b)=>a.id-b.id); }
  if(autopilot.skills.length>100) autopilot.skills=autopilot.skills.slice(-80);
  saveAutopilotState();
},1000);
loadAutopilotState();


// ===== Rational planning: time, danger, failure learning, day plan, skill stats =====
function timeInfo(){
  const tod = bot.time ? bot.time.timeOfDay : 0;
  const night = tod >= 12500 && tod < 23500;
  const ticksToNight = night ? 0 : (tod < 12500 ? 12500 - tod : 24000 - tod + 12500);
  const ticksToDawn = night ? 23500 - tod : (tod >= 23500 ? 24000 - tod : 23500 - tod);
  let homeDist = null, homeEtaSec = null;
  if (autopilot.home && bot.entity) {
    homeDist = Math.hypot(bot.entity.position.x - autopilot.home.x, bot.entity.position.z - autopilot.home.z);
    homeEtaSec = Math.round(homeDist / 4.3 * 1.6 + 30); // walk speed, detour factor, margin
  }
  const secToNight = Math.round(ticksToNight / 20);
  return { timeOfDay: tod, night, secToNight, secToDawn: Math.round(ticksToDawn / 20),
    homeDist: homeDist === null ? null : Math.round(homeDist),
    homeEtaSec, canReturnBeforeNight: homeEtaSec === null ? null : secToNight > homeEtaSec,
    shouldHeadHome: !night && homeEtaSec !== null && secToNight <= homeEtaSec + 60 };
}
function dangerInfo(){
  const p = bot.entity ? bot.entity.position : null;
  const hostile = p ? nearestThreat() : null;
  const hd = hostile && p ? hostile.position.distanceTo(p) : 999;
  const ti = timeInfo();
  let score = 0; const reasons = [];
  if (bot.health <= 6) { score += 45; reasons.push('hp-critical'); }
  else if (bot.health <= 10) { score += 30; reasons.push('hp-low'); }
  else if (bot.health <= 14) { score += 15; reasons.push('hp-mid'); }
  if (bot.food <= 4) { score += 30; reasons.push('food-critical'); }
  else if (bot.food <= 8) { score += 18; reasons.push('food-low'); }
  else if (bot.food <= 12) { score += 8; reasons.push('food-mid'); }
  if (hd <= 6) { score += 45; reasons.push('hostile-close:' + hostile.name); }
  else if (hd <= 12) { score += 28; reasons.push('hostile-near:' + hostile.name); }
  else if (hd <= 20) { score += 12; reasons.push('hostile-far:' + hostile.name); }
  if (ti.night && !autopilot.bed) { score += 22; reasons.push('night-no-bed'); }
  else if (ti.night) { score += 12; reasons.push('night'); }
  if (ti.shouldHeadHome) { score += 20; reasons.push('must-head-home'); }
  if (p && autopilot.home && p.y < autopilot.home.y - 6) { score += 18; reasons.push('below-home/underground'); }
  if (p && bot.entity.velocity && bot.entity.velocity.y < -0.6) { score += 25; reasons.push('falling'); }
  return { score: Math.min(100, score), level: score >= 70 ? 'critical' : score >= 45 ? 'high' : score >= 25 ? 'medium' : 'low',
    reasons, hostile: hostile ? { name: hostile.name, distance: Math.round(hd * 10) / 10 } : null };
}
function recordFailure(type, reason){
  const p = bot.entity ? bot.entity.position : null;
  autopilot.memory.failures = autopilot.memory.failures || [];
  const rec = { t: Date.now(), type, reason: String(reason || ''), x: p ? Math.floor(p.x) : null, y: p ? Math.floor(p.y) : null, z: p ? Math.floor(p.z) : null,
    hp: bot.health, food: bot.food, timeOfDay: bot.time ? bot.time.timeOfDay : null };
  autopilot.memory.failures.push(rec);
  autopilot.memory.failures = autopilot.memory.failures.slice(-50);
  if (p && ['death', 'fall', 'stuck', 'task-failed'].includes(type)) {
    autopilot.memory.dangerZones = autopilot.memory.dangerZones || [];
    const near = autopilot.memory.dangerZones.find(d => Math.hypot(d.x - rec.x, d.z - rec.z) < 8);
    if (near) { near.count = (near.count || 1) + 1; near.lastReason = rec.reason; }
    else autopilot.memory.dangerZones.push({ name: type, x: rec.x, z: rec.z, count: 1, lastReason: rec.reason });
    autopilot.blacklist.push({ x: rec.x, z: rec.z, until: Date.now() + 180000 });
  }
  if(type==='death'){ rec.cause=classifyDeath(); const m=metrics(); autopilot.memory.metrics.deaths=(autopilot.memory.metrics.deaths||0)+1; autopilot.memory.metrics.deathCauses=autopilot.memory.metrics.deathCauses||{}; autopilot.memory.metrics.deathCauses[rec.cause]=(autopilot.memory.metrics.deathCauses[rec.cause]||0)+1; decisionLog('death',rec); try{ noteDeathForIntervention(rec); }catch(e){ console.log('intervention death note fail',String(e.message||e)); } }
  apEvent('failure-recorded', type + ' ' + rec.reason);
  return rec;
}
function skillStats(){
  const stats = {};
  for (const sk of autopilot.skills) {
    const st = stats[sk.name] = stats[sk.name] || { succeeded: 0, failed: 0, cancelled: 0, running: 0, reasons: {} };
    if (sk.status === 'succeeded') st.succeeded++;
    else if (sk.status === 'failed') { st.failed++; const r = String(sk.reason || 'unknown').slice(0, 60); st.reasons[r] = (st.reasons[r] || 0) + 1; }
    else if (sk.status === 'cancelled') st.cancelled++;
    else st.running++;
  }
  for (const st of Object.values(stats)) {
    const done = st.succeeded + st.failed;
    st.successRate = done ? Math.round(st.succeeded / done * 100) / 100 : null;
  }
  return stats;
}
function defaultDayPlan(){
  return { date: new Date().toISOString().slice(0, 10), goal: 'bed-first',
    phases: [
      { phase: 'morning', tasks: ['gather_wood', 'craft_tools'], priority: 2 },
      { phase: 'day', tasks: ['hunt_sheep', 'deposit_chest', 'make_bed'], priority: 1 },
      { phase: 'evening', tasks: ['go_home', 'deposit_chest'], priority: 1 },
      { phase: 'night', tasks: ['sleep'], priority: 1 },
    ], note: 'bed before underground/iron/nether' };
}
function currentPhase(tod){
  if (tod < 6000) return 'morning';
  if (tod < 11000) return 'day';
  if (tod < 12500) return 'evening';
  return 'night';
}


// ===== Voyager-style: automatic curriculum, skill library, iterative verification =====
function invMap(){ const inv={}; for(const i of invSummary()) inv[i.name]=(inv[i.name]||0)+i.count; return inv; }
function woolCount(inv){ return Object.entries(inv).filter(([k])=>k.endsWith('_wool')).reduce((a,[,v])=>a+v,0); }

function bedPlan(){
  const inv=invMap(), ti=timeInfo();
  const wool=woolCount(inv);
  const planks=Object.entries(inv).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
  const logs=Object.entries(inv).filter(([k])=>k.endsWith('_log')).reduce((a,[,v])=>a+v,0);
  const sheep=bot.entity?nearestEntity(e=>e.name==='sheep'):null;
  const sheepDist=sheep&&bot.entity?sheep.position.distanceTo(bot.entity.position):null;
  const needWool=Math.max(0,3-wool);
  const steps=[];
  if(planks+logs*4<7) steps.push({step:'gather_wood',estSec:90});
  if(needWool>0) steps.push({step:'hunt_sheep',estSec:Math.round((sheepDist?sheepDist/4.3*1.6:120)+needWool*75)});
  steps.push({step:'craft_bed',estSec:45});
  steps.push({step:'place_bed_safe',estSec:60});
  const estSec=steps.reduce((a,x)=>a+x.estSec,0);
  const feasible=!ti.night&&estSec+120<ti.secToNight;
  return {wool,planks,logs,needWool,sheepDist:sheepDist===null?null:Math.round(sheepDist),steps,estSec,secToNight:ti.secToNight,feasible,
    strategy:ti.night?'shelter_until_dawn':(feasible?'bed_first':'shelter_first')};
}
function decisionLog(event,detail){
  try{
    const ti=timeInfo(), dg=dangerInfo(), cur=curriculum();
    const rec={t:new Date().toISOString(),event,detail:detail||null,position:bot.entity?{x:Math.round(bot.entity.position.x),y:Math.round(bot.entity.position.y),z:Math.round(bot.entity.position.z)}:null,
      hp:bot.health,food:bot.food,timeOfDay:ti.timeOfDay,secToNight:ti.secToNight,danger:dg,bedPlan:bedPlan(),
      curriculumNext:cur.next.slice(0,3),goal:autopilot.goal,
      tasks:autopilot.tasks.filter(t=>['running','pending','paused'].includes(t.status)).map(t=>({id:t.id,type:t.type,status:t.status,priority:t.priority,reason:t.reason||null}))};
    fs.appendFileSync('decision.log',JSON.stringify(rec)+'\n');
    autopilot.memory.decisions=(autopilot.memory.decisions||[]).concat([rec]).slice(-50);
  }catch(e){ console.log('decision log fail',String(e.message||e)); }
}
function classifyDeath(){
  const ti=timeInfo(), dg=dangerInfo(), bp=bedPlan();
  if(ti.night&&!autopilot.bed&&bp.strategy!=='shelter_until_dawn') return 'decision_delay';
  if(dg.reasons.some(r=>r.startsWith('hostile'))) return 'hostile_handling';
  if(autopilot.escalation>=3) return 'movement_stuck';
  if(!bp.feasible&&!ti.night) return 'time_estimate';
  if(autopilot.goal&&autopilot.goal.type==='hunt'&&ti.night) return 'task_priority';
  return 'other';
}
function metrics(){
  const m=autopilot.memory.metrics=autopilot.memory.metrics||{runs:0,firstNightSurvived:0,firstDayBed:0,deaths:0,survivalSecTotal:0,taskOverruns:0,tasksDone:0,stuckEvents:0,stuckRecovered:0,deathCauses:{}};
  return {...m,
    firstNightSurvivalRate:m.runs?Math.round(m.firstNightSurvived/m.runs*100)/100:null,
    firstDayBedRate:m.runs?Math.round(m.firstDayBed/m.runs*100)/100:null,
    avgSurvivalSec:m.deaths?Math.round(m.survivalSecTotal/m.deaths):null,
    taskOverrunRate:m.tasksDone?Math.round(m.taskOverruns/m.tasksDone*100)/100:null,
    avgTaskDurationSec:m.tasksDone?Math.round((m.taskDurationSecTotal||0)/m.tasksDone):null,
    stuckRecoveryRate:m.stuckEvents?Math.round(m.stuckRecovered/m.stuckEvents*100)/100:null};
}
function curriculum(){
  const inv=invMap(), ti=timeInfo(), dg=dangerInfo();
  const planks=Object.entries(inv).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
  const logs=Object.entries(inv).filter(([k])=>k.endsWith('_log')).reduce((a,[,v])=>a+v,0);
  const wool=woolCount(inv), hasBedItem=Object.keys(inv).some(k=>k.endsWith('_bed'));
  const food=['cooked_mutton','cooked_porkchop','cooked_beef','cooked_chicken','bread','mutton','porkchop','beef','chicken','baked_potato','golden_carrot','carrot','apple'].reduce((a,k)=>a+(inv[k]||0),0);
  const tasks=[];
  const add=(skill,reason,verify,params={})=>{
    const retry=retryInfo(skill);
    const adjusted=adjustedRetryParams(skill,params);
    tasks.push({skill,reason,verify,params:adjusted,retry:retry?{active:retry.active,retryAt:retry.retryAt,remainingMs:retry.remainingMs,class:retry.class,failures:retry.failures,fallbackAction:retry.fallbackAction}:null});
  };
  const homeDist=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):0;
  const hostile=nearestThreat(); const hostileDist=hostile&&bot.entity?hostile.position.distanceTo(bot.entity.position):999;
  const returnDeadline=ti.shouldHeadHome||(!ti.night&&ti.homeEtaSec!==null&&ti.secToNight<=ti.homeEtaSec+180);
  const atHome=homeDist<=3.5;
  const recoveryAllowed=atHome&&!ti.night&&hostileDist>16&&!returnDeadline;
  const safetyOnly=ti.night||returnDeadline||dg.score>=70&&!recoveryAllowed||(bot.health<=6||bot.food<=4)&&!recoveryAllowed||autopilot.emergency?.active||returnInProgress();
  if(safetyOnly){
    if(ti.night&&autopilot.bed) add('sleep','night with bed: sleep before any work','timeOfDay morning after sleep');
    else add('go_home',ti.night?'night: return home and sleep/shelter':(returnDeadline?'return deadline before night':(dg.score>=70?'danger score '+dg.score+' '+dg.reasons.join(','):'low hp/food: return home before work')),'at home or sleeping');
    if(food>0&&bot.food<18) add('eat','eat available food before work','hunger increased');
    return {generatedAt:Date.now(),phase:currentPhase(ti.timeOfDay),secToNight:ti.secToNight,danger:dg,bedPlan:bedPlan(),metrics:metrics(),safetyOnly:true,recoveryAllowed,
      state:{wool,planks,logs,food,bed:autopilot.bed,home:autopilot.home,hp:bot.health,hunger:bot.food,homeDist:Math.round(homeDist),hostileDist:Math.round(hostileDist)},
      next:tasks,lessons:(autopilot.memory.lessons||[]).slice(-8),retryCooldowns:ensureRetryState().cooldowns};
  }
  if(recoveryAllowed&&(bot.health<=10||bot.food<=8)){
    if(food>0) add('eat','recovery at home: eat first','hunger/health recovering');
    else if(bot.health>6&&bot.food>2) add('hunt_food','recovery at home: near-home food hunt only, no sprint, radius 24','food items >=1',{count:1,searchRadius:24,nearHomeOnly:true,recovery:true});
    else add('go_home','critical hp/food and no food: do not hunt, wait at home for AI exception handling','at home, no new hunt');
  }
  const sheepRetry=retryInfo('hunt_sheep');
  const searchRadius=sheepRetry?.nextParams?.searchRadius||32;
  if(!autopilot.bed&&!hasBedItem){
    if(wool<3) add('hunt_sheep',`bed first: wool ${wool}/3, near-home search radius ${searchRadius}`,'wool >=3 in inventory or chest',{count:3,searchRadius,nearHomeOnly:true});
    if(planks+logs*4<7) add('gather_wood',`bed needs 3 planks + table: planks ${planks} logs ${logs}`,'planks+logs*4 >=7',{count:4,maxDistance:32,nearHomeOnly:true});
    if(wool>=3&&planks>=3) add('make_bed','wool and planks ready','bed block placed and memory.bed set');
    const bp=bedPlan(); if(!bp.feasible) add('go_home',`bed not feasible before night (est ${bp.estSec}s vs ${bp.secToNight}s): shelter first`,'shelter set before night');
  }
  const canWorkAway=!ti.night&&!returnDeadline&&homeDist<=((bot.health<=10||bot.food<=8)?28:40)&&ti.secToNight>(ti.homeEtaSec||0)+((bot.health<=10||bot.food<=8)?240:180);
  if(canWorkAway&&bot.food!==undefined&&bot.food<=12&&food===0) add('hunt_food','hunger low and no food, near home in daytime','food items >=2',{count:2,searchRadius:(bot.health<=10||bot.food<=8)?24:32,nearHomeOnly:true,recovery:bot.health<=10||bot.food<=8});
  if(autopilot.bed&&!inv.stone_pickaxe&&!inv.iron_pickaxe&&homeDist<=24&&ti.secToNight>420&&bot.health>6&&bot.food>4) add('craft_tools','bed done: stone tools next, near home with daylight margin','stone_pickaxe in inventory');
  if(canWorkAway&&autopilot.bed&&food<4&&bot.health>10&&bot.food>8) add('hunt_food','stock cooked food near home in daytime','food items >=4',{count:4,searchRadius:32,nearHomeOnly:true});
  if(canWorkAway&&autopilot.bed&&inv.stone_pickaxe&&!inv.iron_chestplate&&homeDist<=24&&ti.secToNight>420) add('mine_iron','bed+house done: iron via staircase only, near home daytime','iron >=24 or iron armor crafted',{count:12,maxDistance:24,nearHomeOnly:true});
  if(canWorkAway&&inv.iron_chestplate&&inv.flint_and_steel&&homeDist<=24) add('build_gate','iron gear + flint ready near home','portal blocks confirmed');
  if(!tasks.length) add(canWorkAway&&bot.health>10&&bot.food>8?'hunt_food':'go_home',canWorkAway?'maintain food stock near home':'wait/return home until safe daylight','food items >=4 or at home',{count:2,searchRadius:24,nearHomeOnly:true});
  return {generatedAt:Date.now(),phase:currentPhase(ti.timeOfDay),secToNight:ti.secToNight,danger:dg,bedPlan:bedPlan(),metrics:metrics(),safetyOnly:false,recoveryAllowed,
    state:{wool,planks,logs,food,bed:autopilot.bed,home:autopilot.home,hp:bot.health,hunger:bot.food,homeDist:Math.round(homeDist),hostileDist:Math.round(hostileDist)},
    next:tasks, lessons:(autopilot.memory.lessons||[]).slice(-8),retryCooldowns:ensureRetryState().cooldowns};
}
const SKILL_LIBRARY_FILE='skill_library.json';
loadSkillLibrary();
function saveSkillLibrary(){
  try{ fs.writeFileSync(SKILL_LIBRARY_FILE,JSON.stringify({library:autopilot.memory.skillLibrary||{},lessons:autopilot.memory.lessons||[],savedAt:Date.now()},null,2)); }catch(e){ console.log('save skill library fail',String(e.message||e)); }
}
function loadSkillLibrary(){
  try{ const d=JSON.parse(fs.readFileSync(SKILL_LIBRARY_FILE,'utf8'));
    autopilot.memory.skillLibrary=d.library||{}; autopilot.memory.lessons=d.lessons||[];
    console.log('loaded skill library',Object.keys(autopilot.memory.skillLibrary).length,'skills, lessons',(d.lessons||[]).length);
  }catch(_){ console.log('no skill library file yet'); }
}
function recordSkillOutcome(sk){
  if(sk.recorded||sk.status==='running') return;
  sk.recorded=true;
  autopilot.memory.skillLibrary=autopilot.memory.skillLibrary||{};
  const lib=autopilot.memory.skillLibrary[sk.name]=autopilot.memory.skillLibrary[sk.name]||{attempts:0,succeeded:0,failed:0,cancelled:0,procedures:[],failReasons:{}};
  lib.attempts++;
  const durationSec=sk.startedAt?Math.round((Date.now()-sk.startedAt)/1000):null;
  const estSec=sk.params&&sk.params.estSec?sk.params.estSec:null;
  const m=metrics(); autopilot.memory.metrics.tasksDone=(autopilot.memory.metrics.tasksDone||0)+1;
  if(durationSec!==null) autopilot.memory.metrics.taskDurationSecTotal=(autopilot.memory.metrics.taskDurationSecTotal||0)+durationSec;
  if(estSec&&durationSec>estSec){ autopilot.memory.metrics.taskOverruns=(autopilot.memory.metrics.taskOverruns||0)+1; }
  decisionLog("skill-outcome",{skill:sk.name,status:sk.status,reason:sk.reason||null,durationSec,estSec,predictionErrorSec:(estSec&&durationSec!==null)?durationSec-estSec:null,improvement:{version:"20261220-v1",note:"collect pickup, duration metrics, lesson env"}});
  const verified=verifySkill(sk);
  if(sk.status==='succeeded'&&verified.ok){ lib.succeeded++;
    lib.procedures.push({t:Date.now(),params:sk.params,detail:sk.detail,verify:verified.evidence,position:bot.entity?{x:Math.round(bot.entity.position.x),y:Math.round(bot.entity.position.y),z:Math.round(bot.entity.position.z)}:null});
    lib.procedures=lib.procedures.slice(-10);
  } else if(sk.status==='cancelled'){ lib.cancelled=(lib.cancelled||0)+1;
  } else { lib.failed++;
    const reason=sk.status==='succeeded'?('self-verify failed: '+verified.evidence):String(sk.reason||sk.status);
    lib.failReasons[reason]=(lib.failReasons[reason]||0)+1;
    if(sk.status==='succeeded'){ sk.status='failed'; sk.reason=reason; sk.endReason=reason; sk.retry=scheduleRetry(sk.name,reason,sk.params||{}); }
    autopilot.memory.lessons=autopilot.memory.lessons||[];
    autopilot.memory.lessons.push({t:Date.now(),skill:sk.name,lesson:reason,env:{night:timeInfo().night,hp:bot.health,food:bot.food,position:bot.entity?{x:Math.round(bot.entity.position.x),y:Math.round(bot.entity.position.y),z:Math.round(bot.entity.position.z)}:null},curriculumNext:curriculum().next[0]?.skill||null});
    autopilot.memory.lessons=autopilot.memory.lessons.slice(-30);
  }
  apEvent('skill-library',`${sk.name} ${sk.status} attempts ${lib.attempts} ok ${lib.succeeded}`);
  try{ noteSkillOutcomeForIntervention(sk); }catch(e){ console.log('intervention skill note fail',String(e.message||e)); }
  saveSkillLibrary(); saveAutopilotState();
}
function verifySkill(sk){
  const inv=invMap();
  switch(sk.name){
    case 'hunt_sheep': return {ok:woolCount(inv)>=(sk.params.count||1),evidence:`wool ${woolCount(inv)}`};
    case 'gather_wood': return {ok:Object.entries(inv).some(([k,v])=>k.endsWith('_log')&&v>0)||Object.entries(inv).some(([k,v])=>k.endsWith('_planks')&&v>=4),evidence:JSON.stringify(inv)};
    case 'make_bed': return {ok:!!autopilot.bed,evidence:'bed '+(autopilot.bed?JSON.stringify(autopilot.bed):'null')};
    case 'go_home': return {ok:!!(autopilot.home&&bot.entity&&bot.entity.position.distanceTo(new Vec3(autopilot.home.x,autopilot.home.y,autopilot.home.z))<=4),evidence:'dist to home'};
    case 'eat': return {ok:bot.food>6,evidence:'food '+bot.food};
    default: return {ok:sk.status==='succeeded',evidence:sk.detail||sk.reason||''};
  }
}

// ===== Skill layer (ROS 2 Action equivalent) =====
const SKILL_DEFS=[
 {name:'go_home',desc:'家に帰る',params:{}},
 {name:'hunt_sheep',desc:'羊を狩って羊毛・羊肉を回収',params:{count:1}},
 {name:'hunt_food',desc:'動物を狩って食料確保',params:{count:2}},
 {name:'gather_wood',desc:'原木を集める',params:{count:8}},
 {name:'gather_stone',desc:'丸石を集める',params:{count:24}},
 {name:'craft_tools',desc:'石道具・かまどを作る',params:{}},
 {name:'make_bed',desc:'羊毛3個でベッド作成・設置',params:{}},
 {name:'deposit_chest',desc:'貴重品・羊毛をチェストへ預ける',params:{items:['white_wool']}},
 {name:'mine_iron',desc:'鉄を掘る',params:{count:24}},
 {name:'build_gate',desc:'ネザーゲート作成・点火',params:{}},
 {name:'enter_nether',desc:'ネザーに入ってモンスターを倒す',params:{}},
 {name:'sleep',desc:'ベッドで寝る',params:{}},
 {name:'eat',desc:'食事する',params:{}},
 {name:'goto',desc:'指定地点へ移動',params:{x:0,y:0,z:0}},
];
function skillProgress(sk){
  if(!sk) return sk;
  const task=autopilot.tasks.find(t=>t.id===sk.taskId);
  const inv={}; for(const i of invSummary()) inv[i.name]=(inv[i.name]||0)+i.count;
  let progress=sk.progress||0, detail=autopilot.lastAction;
  if(sk.status==='running'){
    if(task&&task.status==='completed'){ finishExecutionSkill(sk,'succeeded',task.reason||'done',{syncTask:false}); progress=1; }
    else if(task&&task.status==='failed'){ finishExecutionSkill(sk,task.cancelRequested?'cancelled':'failed',task.reason||'task failed',{syncTask:false}); }
    else if(sk.name==='go_home'&&autopilot.home&&bot.entity){
      const d=bot.entity.position.distanceTo(new Vec3(autopilot.home.x,autopilot.home.y,autopilot.home.z));
      progress=Math.max(0,Math.min(1,1-d/Math.max(1,sk.startDist||d))); detail=`home dist ${d.toFixed(1)}`;
      if(d<=3) finishExecutionSkill(sk,'succeeded','arrived');
    } else if(sk.name==='sleep'&&(bot.isSleeping||(bot.time&&bot.time.timeOfDay>=23500))){
      finishExecutionSkill(sk,'succeeded',bot.isSleeping?'sleeping':'morning'); progress=1;
    } else if(sk.name==='hunt_sheep'){
      progress=Math.min(1,(inv.white_wool||0)/Math.max(1,sk.params.count||1)); detail=`wool ${inv.white_wool||0}`;
      if((inv.white_wool||0)>=(sk.params.count||1)) finishExecutionSkill(sk,'succeeded','wool obtained');
    } else if(sk.name==='hunt_food'){
      const f=['mutton','porkchop','beef','chicken','cooked_mutton','cooked_porkchop','cooked_beef','cooked_chicken'].reduce((a,k)=>a+(inv[k]||0),0);
      progress=Math.min(1,f/Math.max(1,sk.params.count||2)); detail=`food items ${f}`;
      if(f>=(sk.params.count||2)) finishExecutionSkill(sk,'succeeded','food obtained');
    }
    if(sk.status==='running'&&Date.now()>sk.deadline) cancelExecutionSkill(sk,'timeout:skill-deadline');
  }
  sk.progress=sk.status==='succeeded'?1:progress; sk.detail=detail; sk.updatedAt=Date.now();
  return sk;
}
function runSkill(name,params={}){
  const def=SKILL_DEFS.find(d=>d.name===name); if(!def) return {ok:false,error:'unknown skill',skills:SKILL_DEFS.map(d=>d.name)};
  const safe=isSafeSkill(name);
  if(!safe) emergencyController('run-skill-check');
  const retry=retryInfo(name);
  if(!safe&&retry?.active&&!params.force){
    return {ok:false,deferred:true,error:'retry cooldown active',skill:name,retryAt:retry.retryAt,remainingMs:retry.remainingMs,fallbackAction:retry.fallbackAction,retry};
  }
  if(!safe&&(autopilot.emergency?.active||returnInProgress())&&!params.force){
    return {ok:false,deferred:true,error:'emergency/return in progress',skill:name,emergency:autopilot.emergency,fallbackAction:'go_home'};
  }
  const running=autopilot.skills.filter(s=>s.status==='running');
  if(running.length){
    const same=running.find(s=>s.name===name);
    if(same&&safe) return {ok:true,skill:skillProgress(same),alreadyRunning:true};
    if(safe){ for(const s of running) cancelExecutionSkill(s,'preempted by safety skill '+name,{select:false,scheduleRetry:!isSafeSkill(s.name)}); }
    else if(!params.force) return {ok:false,deferred:true,error:'another execution is running',skill:name,running:running.map(s=>({id:s.id,name:s.name,executionId:s.executionId}))};
    else for(const s of running) cancelExecutionSkill(s,'preempted by commander force',{select:false,scheduleRetry:false});
  }
  if(name==='sleep'&&!(bot.time&&bot.time.timeOfDay>=12500&&bot.time.timeOfDay<23500)&&!params.force){
    return {ok:false,deferred:true,error:'not night',skill:name,fallbackAction:'go_home'};
  }
  const known=(autopilot.memory.skillLibrary||{})[name];
  const reused=known&&known.procedures&&known.procedures.length?known.procedures[known.procedures.length-1]:null;
  const mergedParams={...(reused?reused.params:{}),...(retry?.nextParams||{}),...params};
  const timeoutMs=mergedParams.timeoutMs||defaultTimeoutMs(name,null,mergedParams);
  const id=autopilot.nextSkillId++;
  const sk={id,name,params:mergedParams,reusedProcedure:reused?{t:reused.t,detail:reused.detail}:null,status:'running',progress:0,
    detail:reused?'started (reusing known procedure)':'started',reason:null,startedAt:Date.now(),deadline:Date.now()+timeoutMs,timeoutMs,taskId:null,
    startDist:(autopilot.home&&bot.entity)?bot.entity.position.distanceTo(new Vec3(autopilot.home.x,autopilot.home.y,autopilot.home.z)):null,
    cancelToken:{cancelled:false,reason:null},async:false,manualBusyReleased:false,
    ...makeExecutionFields('skill',id,name,name==='go_home'||name==='sleep'?'home':name,mergedParams)};
  sk.skillName=name;
  autopilot.skills.push(sk); autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.history=[];
  if(name==='hunt_sheep'||name==='hunt_food') autopilot.huntExploreStartedAt=Date.now();
  const add=(type,p)=>{ const t=addTask(type,p,safe?100:20,timeoutMs,{skillName:name,skillId:id,force:safe||params.force}); sk.taskId=t.id; t.skillId=id; return t; };
  try{
    let task=null;
    if(name==='go_home') task=add('home',{});
    else if(name==='hunt_sheep') task=add('hunt',{names:['sheep'],count:mergedParams.count||1,searchRadius:mergedParams.searchRadius||32,nearHomeOnly:mergedParams.nearHomeOnly!==false,recovery:!!mergedParams.recovery});
    else if(name==='hunt_food') task=add('hunt',{names:['sheep','pig','cow','chicken'],count:mergedParams.count||2,searchRadius:mergedParams.searchRadius||32,nearHomeOnly:mergedParams.nearHomeOnly!==false,recovery:!!mergedParams.recovery});
    else if(name==='goto') task=add('goto',{x:mergedParams.x,y:mergedParams.y,z:mergedParams.z,range:mergedParams.range??2});
    else if(name==='sleep') task=add('home',{});
    else if(name==='eat'){
      task=add('skill',{});
      eatBest().then(r=>{ if(sk.status==='running') finishExecutionSkill(sk,r.ok?'succeeded':'failed',r.ate||r.error||'no food'); })
        .catch(e=>{ if(sk.status==='running') finishExecutionSkill(sk,'failed',String(e.message||e)); });
    } else {
      task=add('skill',{});
      sk.async=true;
      executeSkillAsync(sk).catch(e=>{
        if(sk.status==='running') finishExecutionSkill(sk,sk.cancelToken.cancelled?'cancelled':'failed',String(e.message||e));
      });
    }
    if(task&&task.status==='deferred'){
      finishExecutionSkill(sk,'cancelled','deferred: emergency/return in progress',{scheduleRetry:false});
      return {ok:false,deferred:true,error:'emergency/return in progress',skill:sk,task};
    }
  }catch(e){ finishExecutionSkill(sk,'failed',String(e.message||e)); }
  apEvent('skill-started',`${sk.id} ${name} execution=${sk.executionId} task=${sk.taskId} deadlineSec=${Math.round(timeoutMs/1000)}`);
  saveAutopilotState();
  return {ok:true,skill:skillProgress(sk)};
}
async function executeSkillAsync(sk){
  const p=sk.params||{}; const token=sk.cancelToken;
  autopilot.manualBusy++; sk.manualBusyReleased=false;
  try{
    throwIfCancelled(token);
    if(sk.name==='gather_wood'){
      const want=p.count||8; const r=await handle({token:cfg.token,cmd:'collect',names:['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log'],count:want,maxDistance:p.maxDistance||32,timeoutMs:Math.min(90000,sk.timeoutMs||90000),cancelToken:token});
      throwIfCancelled(token); sk.progress=Math.min(1,(r.got||0)/Math.max(1,want)); sk.status=(r.got>=want)?'succeeded':'failed'; sk.reason=(r.got>=want)?`got ${r.got}/${want}`:`unreachable or insufficient wood got ${r.got||0}/${want} ${(r.errors||[]).join(';')}`;
    } else if(sk.name==='gather_stone'){
      const want=p.count||24; const r=await handle({token:cfg.token,cmd:'collect',names:['stone','cobblestone'],count:want,maxDistance:p.maxDistance||24,timeoutMs:Math.min(90000,sk.timeoutMs||90000),cancelToken:token});
      throwIfCancelled(token); sk.progress=Math.min(1,(r.got||0)/Math.max(1,want)); sk.status=(r.got>=want)?'succeeded':'failed'; sk.reason=(r.got>=want)?`got ${r.got}/${want}`:`unreachable or insufficient stone got ${r.got||0}/${want} ${(r.errors||[]).join(';')}`;
    } else if(sk.name==='mine_iron'){
      const want=p.count||12; const r=await handle({token:cfg.token,cmd:'collect',names:['iron_ore','deepslate_iron_ore'],count:want,maxDistance:p.maxDistance||24,timeoutMs:Math.min(90000,sk.timeoutMs||90000),cancelToken:token});
      throwIfCancelled(token); sk.progress=r.got?Math.min(1,r.got/want):0; sk.status=r.got?'succeeded':'failed'; sk.reason=r.got?`got ${r.got}`:'no iron ore reachable';
    } else if(sk.name==='craft_tools'){
      const cti=timeInfo(); const chd=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):0;
      if(cti.night||cti.shouldHeadHome||bot.health<=6||bot.food<=4||chd>24||cti.secToNight<=420){
        sk.status='failed'; sk.reason=`deferred safety night=${cti.night} homeDist=${Math.round(chd)} hp=${bot.health} food=${bot.food} secToNight=${cti.secToNight}`;
      } else {
        for(const log of ['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log']){
          throwIfCancelled(token); const planks=log.replace('_log','_planks');
          if(itemCount(planks)<8&&itemCount(log)) await craftItem(planks,Math.min(3,itemCount(log)),undefined,token);
        }
        throwIfCancelled(token); if(itemCount('stick')<4) await craftItem('stick',2,undefined,token).catch(e=>{throwIfCancelled(token);});
        throwIfCancelled(token); if(!itemCount('wooden_pickaxe')&&!itemCount('stone_pickaxe')) await craftItem('wooden_pickaxe',1,undefined,token).catch(e=>{throwIfCancelled(token);});
        throwIfCancelled(token); if(itemCount('cobblestone')<11) await handle({token:cfg.token,cmd:'collect',names:['stone','cobblestone'],count:16,maxDistance:16,timeoutMs:45000,cancelToken:token});
        for(const item of ['stone_pickaxe','stone_sword','stone_axe','furnace','chest']){
          throwIfCancelled(token); try{ await craftItem(item,1,undefined,token); }catch(e){ throwIfCancelled(token); }
        }
        throwIfCancelled(token);
        sk.status=itemCount('stone_pickaxe')?'succeeded':'failed';
        sk.reason=sk.status==='succeeded'?'stone tools ready':'missing materials cobble='+itemCount('cobblestone')+' planks='+Object.entries(invMap()).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
        sk.progress=sk.status==='succeeded'?1:0;
      }
    } else if(sk.name==='make_bed'){
      if(itemCount('white_wool')<3){ sk.status='failed'; sk.reason=`need 3 white_wool, have ${itemCount('white_wool')}`; }
      else { await craftItem('white_bed',1,undefined,token); throwIfCancelled(token); sk.status=itemCount('white_bed')?'succeeded':'failed'; sk.reason=sk.status==='succeeded'?'bed crafted':'missing materials craft failed'; sk.progress=sk.status==='succeeded'?1:0; }
    } else if(sk.name==='deposit_chest'){
      const c=autopilot.memory.chest;
      if(!c){ sk.status='failed'; sk.reason='unreachable chest: no chest memory'; }
      else {
        const r=await handle({token:cfg.token,cmd:'chest',x:c.x,y:c.y,z:c.z,deposit:p.items||['white_wool','iron_ingot','iron_helmet','iron_chestplate','iron_leggings','iron_boots','iron_sword','iron_pickaxe','shield','bucket','flint_and_steel']});
        throwIfCancelled(token); sk.status='succeeded'; sk.progress=1; sk.reason='deposited'; sk.detail=JSON.stringify(r).slice(0,200);
      }
    } else if(sk.name==='build_gate'||sk.name==='enter_nether'){
      const missing=[]; if(itemCount('obsidian')<10) missing.push(`obsidian ${itemCount('obsidian')}/10`); if(!itemCount('flint_and_steel')) missing.push('flint_and_steel');
      sk.status='failed'; sk.reason=missing.length?('missing '+missing.join(', ')):'gate build not yet automated';
    } else { sk.status='failed'; sk.reason='not implemented'; }
  } catch(e){
    if(token.cancelled){ sk.status='cancelled'; sk.reason=token.reason||String(e.message||e); }
    else { sk.status='failed'; sk.reason=String(e.message||e); }
  } finally {
    releaseSkillManualBusy(sk);
    if(sk.status==='running'){ sk.status='failed'; sk.reason='async skill ended without result'; }
    finishExecutionSkill(sk,sk.status,sk.reason);
  }
}
function cancelSkill(id,reason='cancelled by commander'){
  const sk=autopilot.skills.find(x=>x.id===id);
  if(!sk) return {ok:false,error:'no skill'};
  if(sk.status!=='running') return {ok:true,skill:sk};
  cancelExecutionSkill(sk,reason,{scheduleRetry:false});
  selectTask();
  return {ok:true,skill:sk};
}
function skillStatus(id){ if(id){ const sk=autopilot.skills.find(x=>x.id===id); return sk?{ok:true,skill:skillProgress(sk)}:{ok:false,error:'no skill'}; }
  return {ok:true,skills:autopilot.skills.map(skillProgress)}; }

// ===== AI intervention levels: algorithm-first, AI only on exceptions =====
// Level 3: hourly check + AI on failure. Level 2: longer interval, exception-centred.
// Level 1: exception-only + daily summary. Level 0: algorithm-only, major exceptions only.
// Promotion is deliberately conservative; death/major exceptions demote back toward Level 3.
function skillTotals(){
  const lib=autopilot.memory.skillLibrary||{}; let attempts=0,succeeded=0,failed=0;
  const by={};
  for(const [name,v] of Object.entries(lib)){
    attempts+=v.attempts||0; succeeded+=v.succeeded||0; failed+=v.failed||0;
    by[name]={attempts:v.attempts||0,succeeded:v.succeeded||0,failed:v.failed||0,
      successRate:(v.attempts?Math.round((v.succeeded||0)/v.attempts*100)/100:null)};
  }
  return {attempts,succeeded,failed,successRate:attempts?Math.round(succeeded/attempts*100)/100:null,by};
}
function ensureIntervention(){
  const now=Date.now();
  autopilot.memory.intervention=autopilot.memory.intervention||{};
  const iv=autopilot.memory.intervention;
  iv.holdLevel=3; if(iv.level!==undefined&&iv.level!==3) iv.level=3;
  if(iv.level===undefined){
    const totals=skillTotals();
    iv.level=3; iv.levelSince=now; iv.createdAt=now; iv.lastMajorAt=null; iv.lastDeathAt=null;
    iv.deathTimes=[]; iv.exceptions=[]; iv.consecutiveFailures=0; iv.failureKeys={};
    iv.baseline={deaths:(autopilot.memory.metrics?.deaths||0),attempts:totals.attempts,succeeded:totals.succeeded,failed:totals.failed,by:JSON.parse(JSON.stringify(totals.by)),at:now};
    iv.promotions=[]; iv.demotions=[];
  }
  iv.exceptions=iv.exceptions||[]; iv.deathTimes=iv.deathTimes||[]; iv.failureKeys=iv.failureKeys||{};
  iv.baseline=iv.baseline||{deaths:(autopilot.memory.metrics?.deaths||0),attempts:0,succeeded:0,failed:0,at:now};
  if(!iv.baseline.by) iv.baseline.by=JSON.parse(JSON.stringify(skillTotals().by));
  return iv;
}
function resetInterventionBaseline(reason){
  const iv=ensureIntervention(), totals=skillTotals();
  iv.levelSince=Date.now();
  iv.baseline={deaths:(autopilot.memory.metrics?.deaths||0),attempts:totals.attempts,succeeded:totals.succeeded,failed:totals.failed,by:JSON.parse(JSON.stringify(totals.by)),at:Date.now(),reason:reason||null};
}
function stabilityMetrics(){
  const iv=ensureIntervention(), totals=skillTotals(), m=metrics(), now=Date.now();
  const attemptsSince=Math.max(0,totals.attempts-(iv.baseline.attempts||0));
  const succeededSince=Math.max(0,totals.succeeded-(iv.baseline.succeeded||0));
  const deathsSince=Math.max(0,(m.deaths||0)-(iv.baseline.deaths||0));
  const recentDeaths=iv.deathTimes.filter(t=>now-t<86400000).length;
  const recentMajor=iv.exceptions.filter(e=>e.severity==='major'&&now-e.t<86400000).length;
  const sleepTotal=totals.by.sleep||{attempts:0,succeeded:0,successRate:null};
  const goHomeTotal=totals.by.go_home||{attempts:0,succeeded:0,successRate:null};
  const baseSleep=iv.baseline.by?.sleep||{attempts:0,succeeded:0};
  const baseGoHome=iv.baseline.by?.go_home||{attempts:0,succeeded:0};
  const sleep={attempts:Math.max(0,sleepTotal.attempts-(baseSleep.attempts||0)),succeeded:Math.max(0,sleepTotal.succeeded-(baseSleep.succeeded||0))};
  sleep.successRate=sleep.attempts?Math.round(sleep.succeeded/sleep.attempts*100)/100:null;
  const goHome={attempts:Math.max(0,goHomeTotal.attempts-(baseGoHome.attempts||0)),succeeded:Math.max(0,goHomeTotal.succeeded-(baseGoHome.succeeded||0))};
  goHome.successRate=goHome.attempts?Math.round(goHome.succeeded/goHome.attempts*100)/100:null;
  return {
    level:iv.level, levelSince:iv.levelSince, levelAgeHours:Math.round((now-iv.levelSince)/360000)/10,
    survivalSecSinceSpawn:autopilot.spawnedAt?Math.round((now-autopilot.spawnedAt)/1000):null,
    survivalSecSinceDeath:iv.lastDeathAt?Math.round((now-iv.lastDeathAt)/1000):null,
    deathsTotal:m.deaths||0, deathsSinceLevel:deathsSince, deathsLast24h:recentDeaths,
    skillAttempts:totals.attempts, skillSucceeded:totals.succeeded, skillFailed:totals.failed,
    taskSuccessRate:totals.successRate, attemptsSinceLevel:attemptsSince,
    taskSuccessRateSinceLevel:attemptsSince?Math.round(succeededSince/attemptsSince*100)/100:null,
    stuckEvents:m.stuckEvents||0, stuckRecovered:m.stuckRecovered||0, stuckRecoveryRate:m.stuckRecoveryRate,
    sleepAttempts:sleep.attempts, sleepSucceeded:sleep.succeeded, sleepSuccessRate:sleep.successRate, sleepAttemptsTotal:sleepTotal.attempts, sleepSuccessRateTotal:sleepTotal.successRate,
    goHomeAttempts:goHome.attempts, goHomeSucceeded:goHome.succeeded, goHomeSuccessRate:goHome.successRate, goHomeAttemptsTotal:goHomeTotal.attempts, goHomeSuccessRateTotal:goHomeTotal.successRate,
    consecutiveFailures:iv.consecutiveFailures||0, majorExceptionsLast24h:recentMajor,
    exceptionCount:iv.exceptions.length, lastMajorAt:iv.lastMajorAt, lastDeathAt:iv.lastDeathAt
  };
}
function promotionCriteria(){
  const iv=ensureIntervention(), st=stabilityMetrics();
  if(iv.level<=0) return {nextLevel:null,ready:false,criteria:[],note:'already Level 0: algorithm-only, major exceptions only'};
  const cfg={
    3:{nextLevel:2,hours:24,attempts:20,success:0.80,sleep:0.80,goHome:0.80,label:'24h no death/major, >=20 skills, >=80% success'},
    2:{nextLevel:1,hours:72,attempts:50,success:0.85,sleep:0.90,goHome:0.90,label:'72h no death/major, >=50 skills, >=85% success'},
    1:{nextLevel:0,hours:168,attempts:100,success:0.90,sleep:0.90,goHome:0.90,label:'7d no death/major, >=100 skills, >=90% success'}
  }[iv.level];
  const noMajorForHours=iv.lastMajorAt?(Date.now()-iv.lastMajorAt)/3600000:st.levelAgeHours;
  const criteria=[
    {name:'levelAgeHours',required:cfg.hours,actual:st.levelAgeHours,ok:st.levelAgeHours>=cfg.hours},
    {name:'deathsSinceLevel',required:0,actual:st.deathsSinceLevel,ok:st.deathsSinceLevel===0},
    {name:'hoursSinceMajorException',required:cfg.hours,actual:Math.round(noMajorForHours*10)/10,ok:noMajorForHours>=cfg.hours},
    {name:'attemptsSinceLevel',required:cfg.attempts,actual:st.attemptsSinceLevel,ok:st.attemptsSinceLevel>=cfg.attempts},
    {name:'taskSuccessRateSinceLevel',required:cfg.success,actual:st.taskSuccessRateSinceLevel,ok:st.taskSuccessRateSinceLevel!==null&&st.taskSuccessRateSinceLevel>=cfg.success},
    {name:'sleepSuccessRate',required:cfg.sleep,actual:st.sleepSuccessRate,ok:st.sleepAttempts<3||(st.sleepSuccessRate!==null&&st.sleepSuccessRate>=cfg.sleep)},
    {name:'goHomeSuccessRate',required:cfg.goHome,actual:st.goHomeSuccessRate,ok:st.goHomeAttempts<3||(st.goHomeSuccessRate!==null&&st.goHomeSuccessRate>=cfg.goHome)},
    {name:'stuckRecoveryRate',required:0.70,actual:st.stuckRecoveryRate,ok:st.stuckEvents<3||(st.stuckRecoveryRate!==null&&st.stuckRecoveryRate>=0.70)}
  ];
  return {nextLevel:cfg.nextLevel,ready:criteria.every(c=>c.ok),label:cfg.label,criteria};
}
function interventionStatus(){
  const iv=ensureIntervention();
  return {level:iv.level,mode:['algorithm-only-major-exceptions','exception-only-daily-summary','exception-centred-longer-checks','hourly-check-ai-on-failure'][iv.level],
    levelSince:iv.levelSince,lastMajorAt:iv.lastMajorAt,lastDeathAt:iv.lastDeathAt,
    stability:stabilityMetrics(),promotion:promotionCriteria(),
    recentExceptions:iv.exceptions.slice(-10),autoCurriculum:{enabled:!cfg.idleOnly,lastSkill:autoCurriculumState.lastSkill,lastStartAt:autoCurriculumState.lastStartAt}};
}
function demoteIntervention(toLevel,reason){
  const iv=ensureIntervention(), from=iv.level, target=Math.max(from,Math.min(3,toLevel));
  if(target!==from){
    iv.level=target; iv.demotions=(iv.demotions||[]).concat([{t:Date.now(),from,to:target,reason}]).slice(-20);
    resetInterventionBaseline('demotion:'+reason);
    console.log('intervention demoted',from,'->',target,reason);
  }
  return iv.level;
}
function recordException(type,severity,detail,opts={}){
  const iv=ensureIntervention(), now=Date.now();
  const key=opts.key||type, cooldownMs=opts.cooldownMs??1800000;
  const last=[...iv.exceptions].reverse().find(e=>e.key===key);
  if(last&&now-last.t<cooldownMs&&!opts.force) return null;
  const rec={t:now,iso:new Date(now).toISOString(),type,severity:severity||'warning',key,detail:detail||null,
    levelBefore:iv.level,position:bot.entity?.position?{x:Math.round(bot.entity.position.x*10)/10,y:Math.round(bot.entity.position.y*10)/10,z:Math.round(bot.entity.position.z*10)/10}:null,
    hp:bot.health,food:bot.food,timeOfDay:bot.time?.timeOfDay,dimension:bot.game?.dimension||null,goal:autopilot.goal};
  iv.exceptions.push(rec); iv.exceptions=iv.exceptions.slice(-100);
  try{ fs.appendFileSync('exception.log',JSON.stringify(rec)+'\n'); }catch(e){ console.log('exception log fail',String(e.message||e)); }
  console.log('exception',JSON.stringify(rec));
  if(severity==='major'){ iv.lastMajorAt=now; demoteIntervention(3,type); }
  else if(severity==='warning'&&iv.level<3){ iv.lastMajorAt=iv.lastMajorAt||null; demoteIntervention(iv.level+1,type); }
  rec.levelAfter=iv.level;
  try{ saveAutopilotState(); }catch(_){}
  return rec;
}
function noteDeathForIntervention(rec){
  const iv=ensureIntervention(), now=Date.now();
  iv.lastDeathAt=now; iv.deathTimes.push(now); iv.deathTimes=iv.deathTimes.filter(t=>now-t<7*86400000);
  const recent=iv.deathTimes.filter(t=>now-t<3600000).length;
  recordException(recent>=2?'consecutive-deaths':'death','major',{cause:rec.cause||null,reason:rec.reason||null,deathsLastHour:recent},{key:'death',cooldownMs:0,force:true});
}
function noteSkillOutcomeForIntervention(sk){
  const iv=ensureIntervention(), now=Date.now();
  if(sk.status==='succeeded'){ iv.consecutiveFailures=0; return; }
  if(sk.status!=='failed') return;
  iv.consecutiveFailures=(iv.consecutiveFailures||0)+1;
  const key=`${sk.name}:${String(sk.reason||'failed').slice(0,80)}`;
  const arr=(iv.failureKeys[key]=iv.failureKeys[key]||[]).filter(t=>now-t<3600000);
  arr.push(now); iv.failureKeys[key]=arr;
  if(arr.length>=3) recordException('repeated-failure','warning',{skill:sk.name,reason:sk.reason||null,countLastHour:arr.length},{key:'repeated:'+key});
  if(iv.consecutiveFailures>=3) recordException('consecutive-task-failures','warning',{count:iv.consecutiveFailures,lastSkill:sk.name,reason:sk.reason||null},{key:'consecutive-task-failures'});
}
const interventionMonitor={samples:[],dangerSince:0,foodSince:0,nightSince:0,lastPos:null,lastDimension:null,lastPromotionCheck:0};
function maybePromoteIntervention(){
  const iv=ensureIntervention(); iv.holdLevel=3; if(iv.level!==3) iv.level=3; return false; // Priority 1-3 implementation: maintain Level 3, do not promote
  const promo=promotionCriteria();
  if(!promo.ready) return false;
  const from=iv.level; iv.level=promo.nextLevel;
  iv.promotions=(iv.promotions||[]).concat([{t:Date.now(),from,to:iv.level,criteria:promo.criteria}]).slice(-20);
  resetInterventionBaseline('promotion');
  console.log('intervention promoted',from,'->',iv.level);
  try{ fs.appendFileSync('exception.log',JSON.stringify({t:Date.now(),iso:new Date().toISOString(),type:'intervention-promotion',severity:'info',from,to:iv.level})+'\n'); }catch(_){}
  saveAutopilotState();
  return true;
}
function monitorIntervention(){
  try{
    if(!bot.entity?.position||bot.health===undefined) return;
    const iv=ensureIntervention(), now=Date.now(), p=bot.entity.position;
    const dim=bot.game?.dimension||null;
    if(interventionMonitor.lastDimension&&dim&&dim!==interventionMonitor.lastDimension){
      recordException('unexpected-dimension-change','major',{from:interventionMonitor.lastDimension,to:dim},{key:'dimension-change',cooldownMs:0,force:true});
    }
    interventionMonitor.lastDimension=dim;
    if(interventionMonitor.lastPos){
      const jump=Math.hypot(p.x-interventionMonitor.lastPos.x,p.y-interventionMonitor.lastPos.y,p.z-interventionMonitor.lastPos.z);
      if(jump>64&&bot.health>0) recordException('large-position-jump','warning',{jump:Math.round(jump),from:interventionMonitor.lastPos,to:{x:p.x,y:p.y,z:p.z}},{key:'position-jump'});
    }
    interventionMonitor.lastPos={x:p.x,y:p.y,z:p.z};
    const inv=invMap();
    const foodItems=['cooked_mutton','cooked_porkchop','cooked_beef','cooked_chicken','bread','baked_potato','golden_carrot','carrot','apple'].reduce((a,k)=>a+(inv[k]||0),0);
    if(bot.health<=6||bot.food<=2){
      if(!interventionMonitor.dangerSince) interventionMonitor.dangerSince=now;
      else if(now-interventionMonitor.dangerSince>=60000) recordException('hp-hunger-critical-unrecovered','major',{hp:bot.health,food:bot.food,foodItems,durationSec:Math.round((now-interventionMonitor.dangerSince)/1000)},{key:'hp-hunger-critical'});
    } else interventionMonitor.dangerSince=0;
    if(bot.food<=6&&foodItems===0){
      if(!interventionMonitor.foodSince) interventionMonitor.foodSince=now;
      else if(now-interventionMonitor.foodSince>=300000) recordException('food-depleted','major',{food:bot.food,foodItems,durationSec:Math.round((now-interventionMonitor.foodSince)/1000)},{key:'food-depleted'});
    } else interventionMonitor.foodSince=0;
    const ti=timeInfo();
    const farHome=autopilot.home?Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)>32:false;
    if(ti.night&&!bot.isSleeping&&(!autopilot.bed||farHome)){
      if(!interventionMonitor.nightSince) interventionMonitor.nightSince=now;
      else if(now-interventionMonitor.nightSince>=300000) recordException('night-no-bed-or-shelter','warning',{bed:autopilot.bed,home:autopilot.home,farHome,durationSec:Math.round((now-interventionMonitor.nightSince)/1000)},{key:'night-no-shelter'});
    } else interventionMonitor.nightSince=0;
    // Known bed/chest loss, only when close enough that the block should be loaded.
    const checkKnown=(pos,kind,okNames)=>{
      if(!pos) return;
      const d=Math.hypot(p.x-pos.x,p.y-pos.y,p.z-pos.z);
      if(d>16) return;
      const b=bot.blockAt(new Vec3(pos.x,pos.y,pos.z));
      if(b&&!okNames(b.name)) recordException(kind+'-lost','major',{expected:pos,found:b.name},{key:kind+'-lost'});
    };
    checkKnown(autopilot.bed,'bed',n=>n.endsWith('_bed'));
    checkKnown(autopilot.memory?.chest,'chest',n=>['chest','trapped_chest','barrel'].includes(n));
    // Same small area for 5 minutes while a non-idle goal is active.
    interventionMonitor.samples.push({t:now,x:p.x,z:p.z,goal:autopilot.goal?.type||'idle',sleeping:!!bot.isSleeping});
    interventionMonitor.samples=interventionMonitor.samples.filter(x=>now-x.t<=300000);
    const samples=interventionMonitor.samples;
    if(samples.length>=25&&now-samples[0].t>=290000){
      const xs=samples.map(x=>x.x), zs=samples.map(x=>x.z);
      const spread=Math.hypot(Math.max(...xs)-Math.min(...xs),Math.max(...zs)-Math.min(...zs));
      const active=samples.some(x=>!['idle','sleep'].includes(x.goal)&&!x.sleeping);
      if(active&&spread<2){
        const m=metrics(); autopilot.memory.metrics.stuckEvents=(autopilot.memory.metrics.stuckEvents||0)+1;
        recordException('stuck-same-area-5min','warning',{spread:Math.round(spread*10)/10,goal:autopilot.goal},{key:'stuck-same-area'});
        interventionMonitor.samples=[];
      }
    }
    if(now-interventionMonitor.lastPromotionCheck>=3600000){
      interventionMonitor.lastPromotionCheck=now;
      maybePromoteIntervention();
    }
  }catch(e){ console.log('intervention monitor fail',String(e.message||e)); }
}
setInterval(monitorIntervention,10000);
// Algorithm-first operation: when idle, the Bot itself starts the next curriculum skill.
// Emergency/return blocks new work; retry cooldowns are persistent in memory.retry.
const autoCurriculumState={lastStartAt:0,lastSkill:null,cooldownUntil:{}};
function autoCurriculumTick(){
  try{
    if(cfg.idleOnly||!bot.entity?.position||bot.health===undefined||bot.health<=0||bot.isSleeping) return;
    emergencyController('auto-curriculum-check');
    for(const sk of autopilot.skills.filter(x=>x.status==='running')) skillProgress(sk);
    const runningSkill=autopilot.skills.some(x=>x.status==='running');
    const runningTask=autopilot.tasks.some(t=>t.status==='running');
    if(runningSkill||runningTask||autopilot.manualBusy>0) return;
    if(autopilot.goal&&autopilot.goal.type!=='idle') return;
    if(Date.now()-autoCurriculumState.lastStartAt<15000) return;
    const cur=curriculum();
    const safetyOnly=!!cur.safetyOnly||autopilot.emergency?.active||returnInProgress();
    const recoveryOnly=!!cur.recoveryAllowed&&(bot.health<=10||bot.food<=8);
    const allowed=safetyOnly?new Set(['go_home','sleep','eat']):
      recoveryOnly?new Set(['hunt_food','eat','sleep','go_home','gather_wood','gather_stone','craft_tools']):
      new Set(['go_home','hunt_sheep','hunt_food','gather_wood','gather_stone','craft_tools','make_bed','deposit_chest','mine_iron','build_gate','sleep','eat']);
    let chosen=null;
    for(const proposal of (cur.next||[])){
      if(!allowed.has(proposal.skill)) continue;
      const retry=retryInfo(proposal.skill);
      if(retry?.active){
        const fallback=retry.fallbackAction;
        if(fallback&&allowed.has(fallback)&&!retryInfo(fallback)?.active){
          chosen={skill:fallback,reason:`fallback for ${proposal.skill} retry class=${retry.class}`,params:fallback==='hunt_food'?{count:1,searchRadius:24,nearHomeOnly:true,recovery:recoveryOnly}:fallback.startsWith('gather_')?{count:4,maxDistance:24,nearHomeOnly:true}:{}};
          break;
        }
        continue;
      }
      chosen=proposal; break;
    }
    if(!chosen){
      if(safetyOnly&&autopilot.home) forceReturnHome(timeInfo().night?'night-return':'safety-return');
      return;
    }
    const chosenHomeDist=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):999;
    if(chosen.skill==='go_home'&&chosenHomeDist<=3.5&&!timeInfo().night){
      autoCurriculumState.lastStartAt=Date.now();
      return;
    }
    autoCurriculumState.lastStartAt=Date.now(); autoCurriculumState.lastSkill=chosen.skill;
    console.log('auto-curriculum start',chosen.skill,chosen.reason,'params',JSON.stringify(chosen.params||{}));
    const result=runSkill(chosen.skill,chosen.params||{});
    if(!result.ok) console.log('auto-curriculum deferred',chosen.skill,result.error||'',result.fallbackAction||'');
  }catch(e){ console.log('auto-curriculum fail',String(e.message||e)); }
}
setInterval(autoCurriculumTick,5000);

function commanderSummary(){
  const o=observation(); const inv={}; for(const i of o.inventory) inv[i.name]=(inv[i.name]||0)+i.count;
  const hostiles=o.entities.filter(e=>HOSTILES.has(e.name)).slice(0,5).map(e=>({name:e.name,distance:Math.round(e.distance)}));
  const prey=o.entities.filter(e=>['sheep','pig','cow','chicken'].includes(e.name)).slice(0,5).map(e=>({name:e.name,distance:Math.round(e.distance),position:e.position}));
  const night=o.timeOfDay>=12500&&o.timeOfDay<23500;
  const needs=[];
  if(o.food<=10) needs.push('food'); if((inv.white_wool||0)<3&&!autopilot.bed) needs.push('wool/bed');
  if(!inv.stone_pickaxe&&!inv.iron_pickaxe) needs.push('tools'); if(!inv.iron_chestplate) needs.push('iron armor');
  if(night) needs.push('shelter/sleep');
  return {position:o.position,health:o.health,food:o.food,timeOfDay:o.timeOfDay,night,dimension:o.dimension,
    inventory:inv,equipment:o.equipment,hostiles,prey,needs,
    home:autopilot.home,memory:autopilot.memory,
    skills:autopilot.skills.slice(-5).map(skillProgress),
    availableSkills:SKILL_DEFS.map(d=>d.name),
    lidar:o.lidar?.summary||null, plan:autopilot.plan?{length:autopilot.plan.length,avoidedHighCost:autopilot.plan.avoidedHighCost}:null,
    time:timeInfo(), danger:dangerInfo(), skillStats:skillStats(),
    dayPlan:autopilot.dayPlan||defaultDayPlan(), currentPhase:currentPhase(o.timeOfDay),
    recentFailures:(autopilot.memory.failures||[]).slice(-5),curriculum:curriculum(),skillLibrary:autopilot.memory.skillLibrary||{},execution:executionStatus(),intervention:interventionStatus()};
}

async function handle(req) {
  if (cfg.token && req.token !== cfg.token) throw new Error('bad token');
  if(cfg.idleOnly){
    const allowed=new Set(['observe','lidar','plan','autopilot','listSkills','skillStatus','commanderSummary','curriculum','skillLibrary','listTasks','stop','clearGoal','setGoal','quit',...(cfg.idleEat?['eatBest']:[]),...(cfg.idlePoppy?['idlePoppy']:[]),...(cfg.idleSleep?['idleSleep']:[]),'chatParse','interventionStatus','executionStatus','executionSelfTest']);
    if(!allowed.has(req.cmd)) throw new Error('idle-only mode: command not allowed: '+req.cmd);
    if(req.cmd==='setGoal' && !['idle','goto'].includes(req.type||'idle')) throw new Error('idle-only mode: only idle/goto goals allowed');
  }
  switch (req.cmd) {
    case 'escape': { const start=bot.entity.position.clone(); discardAllExecutions('escape-command',{scheduleRetry:false}); autopilot.manualBusy=0; try{bot.pathfinder.stop();}catch(_){} clearControls(); await clearHeadObstacles('escape').catch(()=>[]); const angles=[0,Math.PI/2,Math.PI,3*Math.PI/2,Math.PI/4,3*Math.PI/4,5*Math.PI/4,7*Math.PI/4]; let best=null; for(const a of angles){ const tx=start.x+Math.cos(a)*14,tz=start.z+Math.sin(a)*14; const plan=planAStar({x:tx,y:start.y,z:tz}); const score=plan&&plan.waypoints?plan.waypoints.length:999; if(!best||score<best.score) best={a,tx,tz,score}; } const dest=clampHomeTarget({x:best.tx,y:start.y,z:best.tz}); autopilot.blacklist.push({x:Math.floor(start.x),z:Math.floor(start.z),until:Date.now()+180000,reason:'escape'}); recordFailure('stuck','escape-command'); autopilot.exploreTarget=dest; autopilot.exploreUntil=Date.now()+20000; const task=addTask('goto',{x:dest.x,y:dest.y,z:dest.z,range:2},90,120000,{skillName:'goto',force:true}); autopilot.pathKey=''; directMoveToward(dest,true); return {ok:true,start:{x:start.x,y:start.y,z:start.z},dest,planScore:best.score,task}; }
    case 'observe': return observation();
    case 'lidar': return computeLidar();
    case 'plan': return planAStar({x:req.x,y:req.y??bot.entity.position.y,z:req.z});
    case 'setGoal': {
      if(!['idle','home'].includes(req.type||'idle')) emergencyController('set-goal-check');
      const curT=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId&&['running','paused'].includes(t.status));
      const newSafe=['idle','home'].includes(req.type||'idle');
      if(curT&&(!autopilot.emergency?.active||newSafe)) cancelExecutionTask(curT,'preempted by commander',{select:false,scheduleRetry:false});
      const task=addTask(req.type||'idle',{x:req.x,y:req.y,z:req.z,range:req.range,names:req.names,username:req.username},req.priority??5,req.timeoutMs||null,{force:!!req.force});
      autopilot.pathKey=''; autopilot.exploreTarget=null; autopilot.equippedForHunt=false;
      apAction('goal-set',JSON.stringify(autopilot.goal));
      return {ok:task.status!=='deferred',deferred:task.status==='deferred',task,autopilot:autopilotState()};
    }
    case 'clearGoal': { discardAllExecutions('cancelled by commander',{scheduleRetry:false}); } clearControls(); try{bot.pathfinder.stop();}catch(_){} apAction('idle','goal cleared'); return {ok:true,autopilot:autopilotState()};
    case 'setHome': {
      if(req.x!==undefined) autopilot.home={x:req.x,y:req.y,z:req.z};
      if(req.bed) autopilot.bed={x:req.bed.x,y:req.bed.y,z:req.bed.z};
      if(req.bedX!==undefined) autopilot.bed={x:req.bedX,y:req.bedY,z:req.bedZ};
      apAction('home-set',JSON.stringify({home:autopilot.home,bed:autopilot.bed}));
      return {ok:true,autopilot:autopilotState()};
    }
    case 'listSkills': return {skills:SKILL_DEFS};
    case 'runSkill': return runSkill(req.skill,req.params||{});
    case 'cancelSkill': return cancelSkill(req.skillId);
    case 'skillStatus': return skillStatus(req.skillId);
    case 'commanderSummary': return commanderSummary();
    case 'interventionStatus': return interventionStatus();
    case 'curriculum': return curriculum();
    case 'skillLibrary': return {library:autopilot.memory.skillLibrary||{},lessons:autopilot.memory.lessons||[]};
    case 'setMemory': { Object.assign(autopilot.memory,req.memory||{}); return {ok:true,memory:autopilot.memory}; }
    case 'setPlan': { autopilot.dayPlan=req.plan||defaultDayPlan(); return {ok:true,dayPlan:autopilot.dayPlan,currentPhase:currentPhase(bot.time?bot.time.timeOfDay:0)}; }
    case 'recordFailure': return {ok:true,record:recordFailure(req.type||'manual',req.reason||'')};
    case 'autopilot': return autopilotState();
    case 'addTask': return {ok:true,task:addTask(req.type||'idle',req.params||{x:req.x,y:req.y,z:req.z,range:req.range,names:req.names,username:req.username},req.priority??5,req.timeoutMs||600000),autopilot:autopilotState()};
    case 'cancelTask': { const t=autopilot.tasks.find(x=>x.id===req.id); if(t) cancelExecutionTask(t,'cancelled by commander',{scheduleRetry:false}); selectTask(); return {ok:true,task:t||null,autopilot:autopilotState()}; }
    case 'listTasks': return {tasks:autopilot.tasks,currentTaskId:autopilot.currentTaskId,execution:executionStatus(),events:autopilot.events.slice(-20)};
    case 'executionStatus': return executionStatus();
    case 'executionSelfTest': return runExecutionSelfTests();
    case 'stop': discardAllExecutions('stopped by commander',{scheduleRetry:false}); autopilot.manualHoldUntil=Date.now()+15000; clearControls(); try{bot.pathfinder.stop();}catch(_){} return { ok: true, autopilot:autopilotState() };
    case 'control': {
      lastControlAt = Date.now();
      const c = req.controls || {};
      for (const name of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
        bot.setControlState(name, !!c[name]);
      }
      if (Number.isFinite(req.yaw) && Number.isFinite(req.pitch)) await bot.look(req.yaw, req.pitch, true);
      if (req.lookAt) await bot.lookAt(new Vec3(req.lookAt.x, req.lookAt.y, req.lookAt.z), true);
      clearTimeout(controlTimer);
      const durationMs = Math.min(3000, Math.max(100, req.durationMs || 700));
      autopilot.manualHoldUntil=Date.now()+durationMs+300;
      const startPos = bot.entity.position.clone();
      controlTimer = setTimeout(() => {
        clearControls();
        // 直接操作で進めていない場合は頭上を確認して壊す
        if (c.forward && Math.hypot(bot.entity.position.x-startPos.x,bot.entity.position.z-startPos.z) < 0.3) {
          requestChain = requestChain.then(async () => {
            console.log('control stuck, clearing head obstacles at', bot.entity.position);
            await clearHeadObstacles('control-stuck');
          }).catch(e => console.log('clearHead error', String(e.message || e)));
        }
      }, durationMs);
      return { ok: true, expiresMs: durationMs };
    }
    case 'intentionalRespawn': {
      if(!(bot.health<=4&&bot.food<=2)) throw new Error('guard: only when hp<=4 and food<=2');
      const before={position:{x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z},hp:bot.health,food:bot.food,inventory:invSummary()};
      try{ decisionLog('intentional-respawn',{reason:'瀕死・空腹・食料なし・帰還不能のため意図的リスポーン',before}); }catch(_){}
      discardAllExecutions('intentional-respawn',{scheduleRetry:false}); autopilot.manualHoldUntil=Date.now()+60000;
      await clearHeadObstacles('intentional-respawn').catch(()=>[]);
      for(let i=0;i<10&&bot.health<=4;i++){
        bot.setControlState('jump',true);
        await new Promise(r=>setTimeout(r,380));
        const bp=bot.entity.position.floored();
        const item=bot.inventory.items().find(x=>['dirt','cobblestone'].includes(x.name));
        if(item){ try{ await bot.equip(item,'hand'); const ref=bot.blockAt(bp.offset(0,-1,0)); if(ref) await bot.placeBlock(ref,new Vec3(0,1,0)); }catch(_){} }
        bot.setControlState('jump',false);
        await new Promise(r=>setTimeout(r,250));
      }
      clearControls();
      const startY=bot.entity.position.y;
      await bot.lookAt(bot.entity.position.offset(10,0,0),true);
      bot.setControlState('forward',true);
      await new Promise(r=>setTimeout(r,3000));
      clearControls();
      for(let i=0;i<20&&bot.health<20;i++) await new Promise(r=>setTimeout(r,500));
      autopilot.manualHoldUntil=0;
      return {ok:true,before,startY,position:bot.entity.position,hp:bot.health,food:bot.food,inventory:invSummary()};
    }
    case 'attack': {
      const e = bot.entities[req.entityId];
      if (!e || e.position.distanceTo(bot.entity.position) > 3.5) throw new Error('entity not attackable');
      await bot.lookAt(e.position.offset(0, (e.height || 1.8) * 0.7, 0), true);
      bot.attack(e);
      return { ok: true };
    }
    case 'dig': {
      const pos = new Vec3(req.x, req.y, req.z);
      const bp=bot.entity.position.floored();
      if(pos.x===bp.x&&pos.z===bp.z&&pos.y<bp.y) throw new Error('refusing to dig straight down');
      const block = bot.blockAt(pos);
      if (!block || ['chest', 'trapped_chest', 'ender_chest', 'barrel', 'bedrock'].includes(block.name)) {
        throw new Error('protected or missing block');
      }
      await equipToolFor(block);
      await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
      await bot.dig(block);
      return { ok: true };
    }
    case 'equip': {
      const item = bot.inventory.items().find(i => i.name === req.item);
      if (!item) throw new Error('item not in inventory');
      await bot.equip(item, req.destination || 'hand');
      return { ok: true };
    }
    case 'eat': await bot.consume(); return { ok: true };
    case 'sleep': {
      const bed = bot.findBlock({ matching: b => b.name.endsWith('_bed'), maxDistance: 8 });
      if (!bed) throw new Error('no bed nearby');
      await bot.sleep(bed);
      return { ok: true };
    }

    case 'goto': return await gotoPos(req.x,req.y,req.z,req.range??1,req.timeoutMs||45000);
    case 'clearHead': return {dug:await clearHeadObstacles('manual'),position:bot.entity.position};
    case 'find': {
      const names=new Set(req.names||[]);
      const blocks=bot.findBlocks({matching:b=>names.has(b.name),maxDistance:req.maxDistance||48,count:req.count||20});
      return blocks.map(p=>{const b=bot.blockAt(p); return {x:p.x,y:p.y,z:p.z,name:blockName(p),metadata:b?b.metadata:null,state:b?b.getProperties():null};});
    }
    case 'collect': {
      const names=new Set(req.names||[]); const want=req.count||1; let got=0; const errors=[]; const collectDeadline=Date.now()+Math.min(req.timeoutMs||50000,90000); const cancelToken=req.cancelToken||null;
      for(let iter=0;iter<want*4 && got<want && Date.now()<collectDeadline;iter++) {
        throwIfCancelled(cancelToken);
        const blocks=bot.findBlocks({matching:b=>names.has(b.name),maxDistance:req.maxDistance||48,count:600})
          .filter(pos=>pos.y<=bot.entity.position.y+3&&pos.y>=bot.entity.position.y-2&&!(autopilot.home&&Math.hypot(pos.x-autopilot.home.x,pos.z-autopilot.home.z)<7&&pos.y<autopilot.home.y)&&[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0]].some(d=>{const a=bot.blockAt(pos.offset(d[0],d[1],d[2])); return a&&!isSolid(a.name);}))
          .sort((a,b)=>(Math.hypot(a.x-bot.entity.position.x,a.z-bot.entity.position.z)+Math.abs(a.y-bot.entity.position.y)*2)-(Math.hypot(b.x-bot.entity.position.x,b.z-bot.entity.position.z)+Math.abs(b.y-bot.entity.position.y)*2));
        if(!blocks.length) break;
        let done=false;
        for(const pos of blocks) {
          throwIfCancelled(cancelToken);
          try {
            await gotoPos(pos.x,pos.y,pos.z,2,15000,cancelToken); if(bot.entity.position.distanceTo(pos)>4.5) continue;
            const block=bot.blockAt(pos); if(!block||!names.has(block.name)) continue;
            await equipToolFor(block); throwIfCancelled(cancelToken); await bot.lookAt(pos.offset(0.5,0.5,0.5),true); const beforeInv=invSummary().reduce((a,i)=>a+i.count,0); await bot.dig(block); throwIfCancelled(cancelToken); done=true;
            await new Promise(r=>setTimeout(r,600));
            for(let pi=0;pi<16;pi++){
              throwIfCancelled(cancelToken);
              if(invSummary().reduce((a,i)=>a+i.count,0)>beforeInv) break;
              const drop=Object.values(bot.entities).filter(e=>e&&e.position&&e.name==='item'&&e.position.distanceTo(bot.entity.position)<10).sort((a,b)=>a.position.distanceTo(bot.entity.position)-b.position.distanceTo(bot.entity.position))[0];
              if(!drop) break;
              directMoveToward(drop.position,true); bot.setControlState('jump',true);
              await new Promise(r=>setTimeout(r,300));
            }
            clearControls();
            try{ await gotoPos(pos.x,pos.y+1,pos.z,0,5000,cancelToken); }catch(e){throwIfCancelled(cancelToken);}
            await pickupNearby(cancelToken).catch(e=>{throwIfCancelled(cancelToken);}); const afterInv=invSummary().reduce((a,i)=>a+i.count,0); if(afterInv>beforeInv) got++; else errors.push('dug but no pickup at '+pos); break;
          } catch(e){throwIfCancelled(cancelToken); errors.push(String(e.message||e)); autopilot.blacklist.push({x:pos.x,z:pos.z,until:Date.now()+180000});}
        }
        await pickupNearby(cancelToken);
        if(!done) break;
      }
      return {got,errors:errors.slice(-3),inventory:invSummary(),position:bot.entity.position};
    }
    case 'inventory': return bot.inventory.slots.map((i,slot)=>i?{slot,name:i.name,count:i.count}:null).filter(Boolean);
    case 'recipes': {
      const item=bot.registry.itemsByName[req.item];
      const table=bot.findBlock({matching:b=>b.name==='crafting_table',maxDistance:8});
      return {item, table: table?.position || null, recipes: bot.recipesFor(item.id,null,1,table).map(r=>({result:r.result,delta:r.delta,ingredients:r.ingredients,inShape:r.inShape}))};
    }
    case 'craft': return await craftItem(req.item,req.count||1,undefined);
    case 'place': { if(req.x===undefined){ const b=bot.entity.position.floored(); for(const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,1,0],[-1,1,0],[0,1,1],[0,1,-1]]){ try{ return await placeItemAt(req.item,b.x+dx,b.y+dy,b.z+dz); }catch(_){} } throw new Error('no adjacent place'); } return await placeItemAt(req.item,req.x,req.y,req.z); }
    case 'activate': {
      const block=bot.blockAt(new Vec3(req.x,req.y,req.z)); if(!block) throw new Error('no block');
      await bot.lookAt(block.position.offset(0.5,0.5,0.5),true); await bot.activateBlock(block); return {ok:true};
    }
    case 'cook': {
      let furnaceBlock=bot.findBlock({matching:b=>b.name==='furnace',maxDistance:8});
      if(!furnaceBlock) {
        if(itemCount('furnace')===0) await craftItem('furnace',1,undefined);
        const base=bot.entity.position.floored();
        for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
          const pos=base.offset(dx,0,dz);
          if(['air','cave_air','short_grass','fern','large_fern','snow'].includes(blockName(pos))) { await placeItemAt('furnace',pos.x,pos.y,pos.z); furnaceBlock=bot.blockAt(pos); break; }
        }
      }
      if(!furnaceBlock) throw new Error('no furnace place');
      const furnace=await bot.openFurnace(furnaceBlock);
      if(furnace.outputItem()) await furnace.takeOutput();
      const stale=furnace.inputItem();
      if(stale && stale.name!==req.item) { try{await furnace.takeInput();}catch(_){} }
      if(furnace.fuelItem()) { try{await furnace.takeFuel();}catch(_){} }
      const fuelRank=n=>n==='coal'||n==='charcoal'?3:(n.endsWith('_log')?2:1);
      const fuel=bot.inventory.items().filter(i=>i.name!==req.item).sort((a,b)=>fuelRank(b.name)-fuelRank(a.name)).find(i=>['coal','charcoal','oak_log','spruce_log','birch_log','jungle_log','acacia_log','dark_oak_log','mangrove_log','cherry_log'].includes(i.name)||i.name.endsWith('_planks'));
      const input=bot.inventory.items().find(i=>i.name===req.item);
      const existing=furnace.inputItem();
      if(!fuel||(!input&&!existing)){furnace.close();throw new Error('missing fuel/input');}
      const want=req.count||8;
      const perFuel=fuel.name==='coal'||fuel.name==='charcoal'?8:(fuel.name.endsWith('_log')?1.5:1.5);
      await furnace.putFuel(fuel.type,null,Math.min(fuel.count,Math.max(1,Math.ceil(want/perFuel)+1)));
      if(input) await furnace.putInput(input.type,null,Math.min(input.count,want));
      const started=Date.now();
      while(Date.now()-started<Math.max(90000,want*12000)) {
        await new Promise(r=>setTimeout(r,2000));
        if(furnace.outputItem() && !furnace.inputItem()) break;
      }
      if(furnace.outputItem()) await furnace.takeOutput();
      furnace.close(); return {inventory:invSummary()};
    }
    case 'say': bot.chat(String(req.text||'')); return {ok:true};
    case 'quit': clearControls(); setTimeout(() => process.exit(0), 500); return { ok: true };
    case 'equipBest': return {worn:await equipBest(),inventory:invSummary()};
    case 'eatBest': return cfg.idleOnly ? await eatIdleFood() : await eatBest();
    case 'idlePoppy': return await processIdlePoppy();
    case 'idleSleep': return await processIdleSleep(!!req.force);
    case 'chatParse': return {results:(req.messages||[]).map(message=>({message,...parseChatIntent(message,req.username||'Tester',req.channel||'chat')}))};
    case 'fight': return await fightTarget(req);
    case 'chest': {
      const block=bot.blockAt(new Vec3(req.x,req.y,req.z));
      if(!block || !['chest','trapped_chest','barrel'].includes(block.name)) throw new Error('no chest there');
      await bot.lookAt(block.position.offset(0.5,0.5,0.5),true);
      const chest=await bot.openChest(block);
      const contents=chest.containerItems().map(i=>({name:i.name,count:i.count}));
      const taken=[];
      for(const name of (req.take||[])) {
        const item=chest.containerItems().find(i=>i.name===name);
        if(item){ await chest.withdraw(item.type,null,item.count); taken.push({name,count:item.count}); }
      }
      const deposited=[];
      for(const name of (req.deposit||[])) {
        for(const item of bot.inventory.items().filter(i=>i.name===name)) {
          try{ await chest.deposit(item.type,null,item.count); deposited.push({name,count:item.count}); }catch(e){ deposited.push({name,error:String(e.message||e)}); }
        }
      }
      const afterRaw=chest.containerItems().map(i=>({name:i.name,count:i.count}));
      chest.close();
      const agg={}; for(const i of afterRaw) agg[i.name]=(agg[i.name]||0)+i.count;
      const after=Object.entries(agg).map(([name,count])=>({name,count}));
      const checkedAt=new Date(Date.now()+9*3600*1000).toISOString().replace('Z','+09:00');
      autopilot.memory={...(autopilot.memory||{}),chest:{x:req.x,y:req.y,z:req.z},storage:{x:req.x,y:req.y,z:req.z},chestContents:after,chestCheckedAt:checkedAt};
      saveAutopilotState();
      try{ decisionLog('chest-check',{chest:{x:req.x,y:req.y,z:req.z},contents:after,checkedAt}); }catch(_){}
      return {contents,taken,deposited,after,checkedAt,inventory:invSummary()};
    }
    case 'ignite': {
      const item=bot.inventory.items().find(i=>i.name==='flint_and_steel');
      if(!item) throw new Error('no flint_and_steel');
      const pos=new Vec3(req.x,req.y,req.z);
      await bot.equip(item,'hand');
      await bot.lookAt(pos.offset(0.5,0.5,0.5),true);
      const ref=bot.blockAt(pos);
      if(!ref) throw new Error('no block to ignite');
      await bot.activateBlock(ref);
      await new Promise(r=>setTimeout(r,800));
      return {ok:true,block:blockName(pos),above:blockName(pos.offset(0,1,0))};
    }
    case 'useItem': {
      const item=bot.inventory.items().find(i=>i.name===req.item);
      if(!item) throw new Error('missing '+req.item);
      await bot.equip(item,'hand');
      if(req.lookAt) await bot.lookAt(new Vec3(req.lookAt.x,req.lookAt.y,req.lookAt.z),true);
      bot.activateItem();
      await new Promise(r=>setTimeout(r,600));
      return {ok:true,inventory:invSummary()};
    }
    case 'fillBucket': return await useBucketAt({ ...req, item: 'bucket' });
    case 'emptyBucket': return await useBucketAt(req);
    case 'useOn': {
      const item=bot.inventory.items().find(i=>i.name===req.item);
      if(!item) throw new Error('missing '+req.item);
      await bot.equip(item,'hand');
      const pos=new Vec3(req.x,req.y,req.z);
      await bot.lookAt(pos.offset(0.5,0.5,0.5),true);
      const cursor=bot.blockAtCursor(6);
      const ref=bot.blockAt(pos);
      let err=null;
      try{ bot.activateItem(); }catch(e){ err=String(e.message||e); }
      await new Promise(r=>setTimeout(r,600));
      return {ok:!err,error:err,cursor:cursor?{name:cursor.name,position:cursor.position}:null,block:ref?ref.name:null,inventory:invSummary()};
    }
    default: throw new Error(`unknown cmd: ${req.cmd}`);
  }
}

const server = net.createServer(sock => {
  clients.add(sock);
  sock.setEncoding('utf8');
  let buf = '';
  sock.on('data', async chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let req;
      try { req = JSON.parse(line); } catch (_) { send(sock, { ok: false, error: 'bad json' }); continue; }
      if (['observe','stop','setGoal','clearGoal','setHome','autopilot','addTask','cancelTask','listTasks','executionStatus','executionSelfTest','interventionStatus'].includes(req.cmd)) {
        try { send(sock, { id: req.id ?? null, ok: true, result: await handle(req) }); }
        catch (e) { send(sock, { id: req.id ?? null, ok: false, error: String(e.message || e) }); }
      } else {
        requestChain = requestChain.then(async () => { const manualWork=['dig','craft','place','collect','chest','cook','activate','useItem','useOn','clearHead','fight','equipBest','eatBest'].includes(req.cmd); autopilot.manualBusy++; if(manualWork){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.manualHoldUntil=Date.now()+20000; } try{bot.pathfinder.stop();}catch(_){} clearControls(); try { send(sock, { id: req.id ?? null, ok: true, result: await handle(req) }); } catch (e) { send(sock, { id: req.id ?? null, ok: false, error: String(e.message || e) }); } finally { autopilot.manualBusy=Math.max(0,autopilot.manualBusy-1); if(manualWork) autopilot.manualHoldUntil=Date.now()+15000; autopilot.pathKey=''; } });
        await requestChain;
      }
    }
  });
  sock.on('close', () => clients.delete(sock));
  sock.on('error', () => clients.delete(sock));
  send(sock, { type: 'hello', agent: 'minecraft-ros2-prototype', radius: cfg.radius });
});

server.listen(cfg.agentPort, cfg.bind, () => {
  console.log(`agent listening ${cfg.bind}:${cfg.agentPort}`);
});
bot.on('chat',(username,message)=>{ handleChatCommand('chat',username,message).catch(e=>console.log('chat handler failed',String(e.message||e))); });
bot.on('whisper',(username,message)=>{ handleChatCommand('whisper',username,message).catch(e=>console.log('whisper handler failed',String(e.message||e))); });
bot.on('wake',()=>{ try{handleIdleWake();}catch(e){console.log('idle wake handler failed',String(e.message||e));} });
bot.once('spawn', () => {
  autopilot.spawnedAt=Date.now();
  console.log(`spawn pos=${bot.entity.position}`);
  if (cfg.viewer) {
    try {
      require('prismarine-viewer').mineflayer(bot, {
        port: cfg.viewerPort,
        firstPerson: true,
        viewDistance: cfg.viewerDistance,
      });
      console.log(`viewer first-person http://192.168.3.7:${cfg.viewerPort}`); try{ require("prismarine-viewer").mineflayer(bot,{port:cfg.viewerPort+1,firstPerson:false,viewDistance:cfg.viewerDistance}); console.log(`viewer third-person http://192.168.3.7:${cfg.viewerPort+1}`);}catch(e){console.log("viewer third failed: "+e.message);}
    } catch (e) {
      console.log(`viewer failed: ${e.message}`);
    }
  }
  broadcast({ type: 'spawn', observation: observation() });
});
bot.on('death', () => {
  const discarded=discardAllExecutions('death:discard-old-execution',{scheduleRetry:true});
  apEvent('death',`bot died; discarded executions=${discarded}`);
  try{recordFailure('death','bot died');}catch(_){}
  clearControls(); try{bot.pathfinder.stop();}catch(_){}
  broadcast({ type: 'death', timestamp: Date.now() });
});
bot.on('spawn', () => {
  if(!autopilot.spawnSeen){ autopilot.spawnSeen=true; return; }
  autopilot.spawnedAt=Date.now();
  const discarded=discardAllExecutions('respawn:discard-old-execution',{scheduleRetry:false});
  apEvent('respawn',`respawned; discarded executions=${discarded}; old hunt/explore not inherited`);
  setTimeout(()=>{ try{ emergencyController('respawn'); }catch(e){ console.log('respawn emergency fail',String(e.message||e)); } },1500);
});
bot.on('kicked', reason => { console.log('kicked', reason); try{ recordException('kicked','major',{reason:String(reason?.translate||reason||'')},{key:'kicked',cooldownMs:0,force:true}); }catch(_){} });
bot.on('error', err => { console.log('error', err.message); try{ recordException('bot-error','warning',{message:String(err.message||err)},{key:'bot-error'}); }catch(_){} });
bot.on('end', reason => { console.log('end', reason); try{ recordException('disconnect','major',{reason:String(reason||'')},{key:'disconnect',cooldownMs:0,force:true}); }catch(_){} clearControls(); setTimeout(() => process.exit(1), 1000); });
setInterval(() => { if (Date.now() - lastControlAt > 3000) clearControls(); }, 500);
