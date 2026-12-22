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
  chunkDig: process.env.MC_CHUNK_DIG === '1',
  noScaffold: process.env.MC_NO_SCAFFOLD !== '0',
};
const SCAFFOLD_MATERIALS=new Set(['stone','dirt','grass_block','cobblestone','cobbled_deepslate','andesite','granite','diorite','tuff','deepslate','tuff_bricks','polished_tuff','polished_andesite','polished_granite','polished_diorite','polished_deepslate','deepslate_bricks','deepslate_tiles','waxed_oxidized_copper','waxed_oxidized_cut_copper','oak_planks','spruce_planks','birch_planks','jungle_planks','acacia_planks','dark_oak_planks','mangrove_planks','cherry_planks','oak_log','spruce_log','birch_log','jungle_log','acacia_log','dark_oak_log','mangrove_log','cherry_log','sand','gravel','netherrack','end_stone','obsidian']);
function noScaffold(){ return cfg.noScaffold || fs.existsSync('no_scaffold.flag'); }
// ===== Optimization metrics / failure classification =====
// Session counters, flushed to opt_metrics.json every 30s.  Used to compare
// before/after: replan rate, plan cache hit rate, skip reasons, recovery
// success, chat response, perception generation time.
const optMetrics={startedAt:new Date().toISOString(),counters:{},timings:{},failures:{}};
function recordOpt(name,n=1){ optMetrics.counters[name]=(optMetrics.counters[name]||0)+n; }
function recordOptTime(name,ms){ const t=optMetrics.timings[name]=optMetrics.timings[name]||{count:0,totalMs:0,maxMs:0}; t.count++; t.totalMs+=ms; t.maxMs=Math.max(t.maxMs,ms); t.avgMs=Math.round(t.totalMs/t.count*10)/10; }
function classifyOptFailure(reason){
  const r=String(reason||'').toLowerCase();
  if(/unreachable|no-stand|existing-route|surface-descend|bridge/.test(r)) return 'unreachable';
  if(/no-scaffold|recovery-incomplete|fall/.test(r)) return 'recovery';
  if(/water|ladder|column/.test(r)) return 'vertical';
  if(/hostile|threat|hp/.test(r)) return 'hostile';
  if(/lava|hazard|protected|bedrock/.test(r)) return 'hazard';
  if(/timeout|deadline/.test(r)) return 'timeout';
  if(/cancel|stop/.test(r)) return 'cancelled';
  if(/chat|ai_review|ambiguous/.test(r)) return 'chat';
  return 'generic';
}
function recordOptFailure(reason){ const c=classifyOptFailure(reason); optMetrics.failures[c]=(optMetrics.failures[c]||0)+1; recordOpt('failure:'+c); }
setInterval(()=>{ try{ fs.writeFileSync('opt_metrics.json',JSON.stringify(optMetrics,null,2)); }catch(_){} },30000);
function placementAllowed(name,purpose=''){
  if(!noScaffold()) return true;
  if(cfg.chunkDig) return false;
  if(!SCAFFOLD_MATERIALS.has(name)) return true;
  return ['house','stairs','flatten','shelter-seal','doorway-seal'].includes(purpose);
}

const bot = mineflayer.createBot({
  host: cfg.host, port: cfg.port, username: cfg.username,
  auth: cfg.auth, version: cfg.version, viewDistance: process.env.MC_VIEW_DISTANCE || 'short',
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
let lidarCache={at:0,points:[],summary:null,farAt:0,farSummary:null};
let farPerceptionCache={at:0,baseX:0,baseY:0,baseZ:0,columns:null,names:null};
let perceptionCache={at:0,data:null};
let chunkDigRuntime=null;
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
  // Far tier: radius 32, step 2, refreshed at most every 5s.  Coarse counts
  // only (no point list) so wide detection does not cost near-tier CPU.
  let farSummary=lidarCache.farSummary, farAt=lidarCache.farAt||0;
  if(now-farAt>=5000){
    const counts={}; let scanned=0, unknown=0;
    for(let dz=-32;dz<=32;dz+=2) for(let dx=-32;dx<=32;dx+=2){
      const d2=dx*dx+dz*dz; if(d2>1024||d2<=256) continue;
      scanned++;
      for(let dy=-2;dy<=3;dy+=2){
        const name=blockName(new Vec3(base.x+dx,base.y+dy,base.z+dz));
        if(name==='unknown'){ unknown++; continue; }
        const kind=classifyBlock(name); if(kind) counts[kind]=(counts[kind]||0)+1;
      }
    }
    farSummary={radius:32,step:2,refreshMs:5000,scannedColumns:scanned,unknownSamples:unknown,counts};
    farAt=now; recordOpt('lidarFarScan');
  }
  summary.far=farSummary;
  lidarCache={at:now,points,summary,farAt,farSummary};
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
    .filter(e => e.distance <= 64)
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

// ===== Perception snapshot for GUI =====
// Compact, read-only view of what the bot currently recognises.  Block names
// are dictionary-encoded and grid cells are tuples so the GUI can poll this
// about once per second without receiving the much larger full observation.
function perceptionSnapshot() {
  const now = Date.now();
  if (perceptionCache.data && now - perceptionCache.at < 1800) { recordOpt('perceptionCacheHit'); return perceptionCache.data; }
  const percStartMs=Date.now(); recordOpt('perceptionGenerate');
  const p = bot.entity?.position || new Vec3(0, 0, 0);
  const base = p.floored();
  const names = [];
  const nameIndex = new Map();
  const ni = name => {
    const n = name || 'unknown';
    if (!nameIndex.has(n)) { nameIndex.set(n, names.length); names.push(n); }
    return nameIndex.get(n);
  };
  const kindOf = name => {
    if (name === 'bubble_column') return 'water';
    if (name === 'unknown') return 'unknown';
    return classifyBlock(name) || 'air';
  };

  // Top-down 3D voxel/cost columns over the full observation radius.
  const columns = [];
  const hazardCounts = { water: 0, lava: 0, drop: 0, ceiling: 0, highCost: 0, unknown: 0, noStand: 0 };
  const nearestHazards = {};
  const noteHazard = (kind, x, y, z, extra = {}) => {
    hazardCounts[kind] = (hazardCounts[kind] || 0) + 1;
    const dist = Math.hypot(x + 0.5 - p.x, z + 0.5 - p.z);
    if (!nearestHazards[kind] || dist < nearestHazards[kind].dist) {
      nearestHazards[kind] = { x, y, z, dist: +dist.toFixed(1), ...extra };
    }
  };
  const nearRadius=Math.min(cfg.radius,12);
  for (let dz = -nearRadius; dz <= nearRadius; dz++) {
    for (let dx = -nearRadius; dx <= nearRadius; dx++) {
      const x = base.x + dx, z = base.z + dz;
      const vc = voxelCell(x, z, base.y);
      if (!vc) {
        columns.push([dx, dz, null, 100, ni('air'), ni('air'), ni('air'), ni('air'), 0, 0]);
        noteHazard('drop', x, base.y, z, { drop: null, reason: 'no standable floor in scanned range' });
        noteHazard('noStand', x, base.y, z, {});
        continue;
      }
      const heightDiff = vc.y - base.y;
      columns.push([
        dx, dz, heightDiff, vc.cost,
        ni(vc.below), ni(vc.feet), ni(vc.head), ni(vc.above),
        vc.ceiling ? 1 : 0, vc.standable ? 1 : 0,
      ]);
      if ([vc.below, vc.feet, vc.head].includes('water') || [vc.below, vc.feet, vc.head].includes('bubble_column')) noteHazard('water', x, vc.y, z, { block: vc.feet === 'water' || vc.feet === 'bubble_column' ? vc.feet : vc.below });
      if ([vc.below, vc.feet, vc.head].includes('lava')) noteHazard('lava', x, vc.y, z, { block: 'lava' });
      if (heightDiff <= -3) noteHazard('drop', x, vc.y, z, { drop: -heightDiff, below: vc.below });
      if (vc.ceiling) noteHazard('ceiling', x, vc.y, z, { above: vc.above });
      if (vc.cost >= 35) noteHazard('highCost', x, vc.y, z, { cost: vc.cost, feet: vc.feet, head: vc.head });
      if ([vc.below, vc.feet, vc.head, vc.above].includes('unknown')) noteHazard('unknown', x, vc.y, z, {});
    }
  }

  // Local 3D voxel grid for the cross-section and isometric views.
  // Tuple: [dx, dy, dz, nameIndex, kind]. Air is omitted.
  const localRadius = 6, localYMin = -4, localYMax = 5;
  const blocks = [];
  const localCounts = {};
  for (let dz = -localRadius; dz <= localRadius; dz++) {
    for (let dx = -localRadius; dx <= localRadius; dx++) {
      for (let dy = localYMin; dy <= localYMax; dy++) {
        const name = blockName(base.offset(dx, dy, dz));
        const kind = kindOf(name);
        if (kind === 'air') continue;
        blocks.push([dx, dy, dz, ni(name), kind]);
        localCounts[kind] = (localCounts[kind] || 0) + 1;
        if (kind === 'unknown') hazardCounts.unknown++;
      }
    }
  }

  const yaw = bot.entity?.yaw || 0;
  const fx = -Math.sin(yaw), fz = Math.cos(yaw); // forward
  const rx = fz, rz = -fx; // right
  const preyNames = new Set(['sheep','pig','cow','chicken','rabbit','goat']);
  const entities = Object.values(bot.entities || {})
    .filter(e => e && e.position && e !== bot.entity)
    .map(e => {
      const dx = e.position.x - p.x, dy = e.position.y - p.y, dz = e.position.z - p.z;
      const distance = e.position.distanceTo(p);
      const forward = dx * fx + dz * fz;
      const right = dx * rx + dz * rz;
      const name = e.name || e.username || 'unknown';
      const category = e.username || e.type === 'player' ? 'player'
        : (typeof HOSTILES !== 'undefined' && HOSTILES.has(name) ? 'hostile'
        : preyNames.has(name) ? 'prey' : name === 'item' ? 'item' : 'other');
      const direction = Math.abs(forward) >= Math.abs(right)
        ? (forward >= 0 ? '前' : '後') : (right >= 0 ? '右' : '左');
      return {
        id: e.id, name, username: e.username || null, type: e.type || null, category,
        health: e.health ?? null,
        position: { x: +e.position.x.toFixed(2), y: +e.position.y.toFixed(2), z: +e.position.z.toFixed(2) },
        distance: +distance.toFixed(1), heightDiff: +dy.toFixed(1),
        forward: +forward.toFixed(1), right: +right.toFixed(1), direction,
        threat: typeof isThreat === 'function' ? !!isThreat(e) : false,
      };
    })
    .filter(e => e.distance <= 64)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 40);

  const runningSkill = (autopilot.skills || []).filter(s => s.status === 'running').slice(-1)[0] || null;
  const currentTask = (autopilot.tasks || []).find(t => t.id === autopilot.currentTaskId) || null;
  let chunk = null;
  try {
    const st = chunkDigLoadState();
    if (st && st.chunkX !== undefined) {
      const cells = st.bounds
        ? openPitCells(st.bounds.xMin, st.bounds.xMax, st.bounds.zMin, st.bounds.zMax, st.yTop, st.yBottom)
        : chunkDigCells(st.chunkX, st.chunkZ, st.yTop, st.yBottom);
      const idx = Math.min(st.nextIndex || 0, cells.length);
      const derivedTarget = idx < cells.length ? cells[idx] : null;
      const target = chunkDigRuntime?.target || derivedTarget;
      chunk = {
        chunkX: st.chunkX, chunkZ: st.chunkZ, bounds: st.bounds || null,
        yTop: st.yTop, yBottom: st.yBottom,
        nextIndex: st.nextIndex || 0, total: cells.length,
        dug: st.dug || 0, skipped: st.skipped || 0, complete: !!st.complete,
        progress: cells.length ? idx / cells.length : 1,
        target: target ? { ...target, block: chunkDigRuntime?.block || blockName(new Vec3(target.x, target.y, target.z)) } : null,
        nextTarget: idx + 1 < cells.length ? cells[idx + 1] : null,
        phase: chunkDigRuntime?.phase || null,
        runtimeUpdatedAt: chunkDigRuntime?.updatedAt || null,
        stateUpdatedAt: st.updatedAt || null,
      };
    }
  } catch (e) {
    chunk = { error: String(e.message || e) };
  }

  // Far tier map: radius 32 step 2, cached 5s (or until bot moves 8+ blocks).
  // Tuple: [dx,dz,heightDiff,cost,belowNameIdx] using farNames dictionary.
  let farColumns, farNames;
  if (farPerceptionCache.columns && now - farPerceptionCache.at < 5000 &&
      Math.hypot(base.x-farPerceptionCache.baseX, base.z-farPerceptionCache.baseZ) < 8 &&
      Math.abs(base.y-farPerceptionCache.baseY) < 8) {
    // Rebase cached offsets to current position.
    const ox=farPerceptionCache.baseX-base.x, oz=farPerceptionCache.baseZ-base.z, oy=farPerceptionCache.baseY-base.y;
    farNames=farPerceptionCache.names;
    farColumns=farPerceptionCache.columns.map(c=>[c[0]+ox,c[1]+oz,c[2]===null?null:c[2]+oy,c[3],c[4]]);
    recordOpt('perceptionFarCacheHit');
  } else {
    farNames=[]; const farIdx=new Map();
    const fni=n=>{ const v=n||'unknown'; if(!farIdx.has(v)){ farIdx.set(v,farNames.length); farNames.push(v);} return farIdx.get(v); };
    farColumns=[];
    for (let dz=-32; dz<=32; dz+=2) for (let dx=-32; dx<=32; dx+=2) {
      const d2=dx*dx+dz*dz; if (d2>1024 || d2<=256) continue;
      const vc=voxelCell(base.x+dx, base.z+dz, base.y);
      if (!vc) farColumns.push([dx,dz,null,100,fni('unknown')]);
      else farColumns.push([dx,dz,vc.y-base.y,vc.cost,fni(vc.feet==='air'||vc.feet==='cave_air'?vc.below:vc.feet)]);
    }
    farPerceptionCache={at:now,baseX:base.x,baseY:base.y,baseZ:base.z,columns:farColumns,names:farNames};
    recordOpt('perceptionFarGenerate');
  }
  const plan = autopilot.plan ? {
    target: autopilot.plan.target || null,
    waypoints: autopilot.plan.waypoints || [],
    rawLength: autopilot.plan.rawLength ?? null,
    length: autopilot.plan.length ?? (autopilot.plan.waypoints || []).length,
    avoidedHighCost: autopilot.plan.avoidedHighCost ?? null,
    waypointCostSum: (autopilot.plan.waypoints || []).reduce((a, w) => a + (w.cost || 0), 0),
    at: autopilot.plan.at || null,
  } : null;
  const lidar = computeLidar();
  const below = blockName(base.offset(0, -1, 0));
  const feet = blockName(base);
  const head = blockName(base.offset(0, 1, 0));
  const above = blockName(base.offset(0, 2, 0));
  const data = {
    type: 'perception',
    generatedAt: now,
    position: { x: p.x, y: p.y, z: p.z },
    blockPosition: { x: base.x, y: base.y, z: base.z },
    velocity: bot.entity?.velocity ? { x: bot.entity.velocity.x, y: bot.entity.velocity.y, z: bot.entity.velocity.z } : null,
    yaw, pitch: bot.entity?.pitch ?? null,
    facing: { x: fx, z: fz },
    dimension: bot.game?.dimension ?? null,
    health: bot.health ?? null, food: bot.food ?? null, oxygen: bot.oxygenLevel ?? null,
    timeOfDay: bot.time?.timeOfDay ?? null,
    onGround: !!bot.entity?.onGround,
    body: { below, feet, head, above, inWater: ['water','bubble_column'].includes(feet) || ['water','bubble_column'].includes(head) },
    radii: {
      map: Math.min(cfg.radius,12),
      mapY: [-12, 3],
      farMap: 32,
      farStep: 2,
      farRefreshMs: 5000,
      lidar: 16,
      lidarY: [-2, 3],
      lidarFar: 32,
      localGrid: localRadius,
      localY: [localYMin, localYMax],
      entities: 64,
      plan: 16,
    },
    names,
    columns,
    farNames,
    farColumns,
    blocks,
    localCounts,
    entities,
    hazards: { counts: hazardCounts, nearest: nearestHazards },
    lidar: { at: lidar.at || null, summary: lidar.summary || null },
    goal: {
      status: autopilot.status || null,
      goal: autopilot.goal || null,
      currentTask: currentTask ? { id: currentTask.id, type: currentTask.type, status: currentTask.status, skillName: currentTask.skillName || null } : null,
      runningSkill: runningSkill ? {
        id: runningSkill.id, name: runningSkill.name, status: runningSkill.status,
        progress: runningSkill.progress || 0, detail: runningSkill.detail || null,
        params: runningSkill.params || {},
      } : null,
      steerTarget: autopilot.steerTarget || null,
      exploreTarget: autopilot.exploreTarget || null,
      lastAction: autopilot.lastAction || null,
      lastActionAt: autopilot.lastActionAt || null,
      replanCount: autopilot.replanCount || 0,
      emergency: autopilot.emergency || null,
    },
    plan,
    chunk,
    danger: typeof dangerInfo === 'function' ? dangerInfo() : null,
  };
  data.generateMs=Date.now()-percStartMs;
  recordOptTime('perceptionMs',data.generateMs);
  perceptionCache = { at: now, data };
  return data;
}

function withTimeout(promise,ms,label){ return Promise.race([promise,new Promise((_,rej)=>setTimeout(()=>rej(new Error(label+' timeout')),ms))]); }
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
async function safeDig(block,token=null){
  throwIfCancelled(token);
  try{
    await withTimeout(bot.dig(block),15000,'dig');
    return;
  }catch(e){
    if(!/enchantments( is not iterable|\.concat is not a function)/i.test(String(e.message||e))) throw e;
  }
  // ViaProxy/newer server item components can make Mineflayer digTime fail
  // on enchanted tools. Fall back to explicit block_dig packets.
  const pos=block.position.clone();
  const name=block.name;
  let waitMs=700;
  if(/(dirt|gravel|sand|grass|podzol|mycelium|snow|clay)/.test(name)) waitMs=250;
  else if(/deepslate|obsidian/.test(name)) waitMs=1200;
  else if(/ore|stone|andesite|diorite|granite|tuff|calcite/.test(name)) waitMs=550;
  for(let attempt=0;attempt<4;attempt++){
    throwIfCancelled(token);
    const cur=bot.blockAt(pos);
    if(!cur||['air','cave_air'].includes(cur.name)) return;
    await bot.lookAt(pos.offset(0.5,0.5,0.5),true).catch(()=>{});
    bot._client.write('block_dig',{status:0,location:pos,face:1});
    const started=Date.now();
    while(Date.now()-started<waitMs){
      throwIfCancelled(token);
      try{ bot.swingArm('right'); }catch(_){}
      await new Promise(r=>setTimeout(r,180));
      const b=bot.blockAt(pos);
      if(!b||['air','cave_air'].includes(b.name)) return;
    }
    bot._client.write('block_dig',{status:2,location:pos,face:1});
    for(let i=0;i<10;i++){
      await new Promise(r=>setTimeout(r,150));
      const b=bot.blockAt(pos);
      if(!b||['air','cave_air'].includes(b.name)) return;
    }
    waitMs*=1.6;
  }
  throw new Error('manual dig did not break '+name+' at '+pos.x+','+pos.y+','+pos.z);
}
const PROTECTED_BLOCKS=new Set(['chest','trapped_chest','ender_chest','barrel','bedrock','crafting_table','furnace','blast_furnace','smoker']);
function isProtectedBlock(block) {
  if(block?.position && typeof autopilot!=='undefined' && autopilot.home){
    const q=block.position,h=autopilot.home;
    if(q.x>=h.x-3&&q.x<=h.x+1&&q.z>=h.z&&q.z<=h.z+8&&q.y>=h.y-4&&q.y<=h.y+3) return true;
  }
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
      if(chunkDigRuntime) Object.assign(chunkDigRuntime,{phase:'digging',updatedAt:Date.now()});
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
  const movements=getMovements();
  movements.allowSprinting=!cfg.idleOnly&&bot.food>6;
  movements.maxDropDown=cfg.chunkDig?1:3;
  movements.canOpenDoors=!cfg.idleOnly;
  bot.pathfinder.setMovements(movements);
  const goalPos=new Vec3(x,y,z);
  const startY=bot.entity.position.y;
  const deadline=Date.now()+timeoutMs;
  let lastError=null;
  for(let attempt=0;attempt<4;attempt++) {
    const remain=deadline-Date.now();
    if(remain<=0) break;
    let stuck=false, fell=false;
    let lastPos=bot.entity.position.clone();
    let lastMoveAt=Date.now();
    const watcher=setInterval(()=>{
      if(token&&token.cancelled){ try{bot.pathfinder.stop();}catch(_){} return; }
      const p=bot.entity.position;
      if(cfg.chunkDig&&y>=startY-2&&p.y<Math.min(startY,y)-3.5){ fell=true; try{bot.pathfinder.stop();}catch(_){} return; }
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
      if(fell) throw new Error("goto fall guard: y "+bot.entity.position.y.toFixed(1)+" goalY "+y);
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
    const hostiles=Object.values(bot.entities).filter(e=>e&&e.position&&typeof HOSTILES!=='undefined'&&HOSTILES.has(e.name));
    const e=Object.values(bot.entities).filter(e=>e&&e.position&&e.name==='item'&&e.position.distanceTo(bot.entity.position)<(cfg.chunkDig?3.5:7)&&Math.abs(e.position.y-bot.entity.position.y)<=(cfg.chunkDig?1:2.5)&&(!autopilot.home||e.position.y>=autopilot.home.y-4)&&!hostiles.some(h=>h.position.distanceTo(e.position)<10||h.position.distanceTo(bot.entity.position)<8)).sort((a,b)=>a.position.distanceTo(bot.entity.position)-b.position.distanceTo(bot.entity.position))[0];
    if(!e) break;
    try{await gotoPos(e.position.x,e.position.y,e.position.z,0,12000,token);}catch(e){throwIfCancelled(token);break;}
    await new Promise(r=>setTimeout(r,250));
  }
}
function tableDistance(table){
  if(!table||!bot.entity?.position) return 999;
  return bot.entity.position.distanceTo(table.position.offset(0.5,0.5,0.5));
}
async function moveAdjacentToBlock(pos,token){
  const spots=[];
  for(const dy of [0,-1,1]) for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1],[2,0],[-2,0],[0,2],[0,-2]]){
    const feet=pos.offset(dx,dy,dz);
    const floor=bot.blockAt(feet.offset(0,-1,0));
    if(!['air','cave_air','short_grass','fern','large_fern','snow'].includes(blockName(feet))) continue;
    if(!['air','cave_air','short_grass','fern','large_fern','snow'].includes(blockName(feet.offset(0,1,0)))) continue;
    if(!floor||floor.boundingBox!=='block'||floor.name.endsWith('_leaves')) continue;
    spots.push({x:feet.x+0.5,y:feet.y,z:feet.z+0.5,dist:bot.entity.position.distanceTo(feet.offset(0.5,0,0.5))});
  }
  spots.sort((a,b)=>a.dist-b.dist);
  let last=null;
  for(const spot of spots.slice(0,3)){
    throwIfCancelled(token);
    try{
      await gotoPos(spot.x,spot.y,spot.z,0.7,spot.dist>8?20000:6000,token);
      if(bot.entity.position.distanceTo(pos.offset(0.5,0.5,0.5))<=3.2) return true;
    }catch(e){ throwIfCancelled(token); last=e; }
  }
  if(last) console.log('move adjacent fail',pos,String(last.message||last));
  return bot.entity.position.distanceTo(pos.offset(0.5,0.5,0.5))<=3.2;
}
async function ensureTable(token){
  throwIfCancelled(token);
  const plan=housePlan();
  const tables=bot.findBlocks({matching:b=>b.name==='crafting_table',maxDistance:16,count:12})
    .map(pos=>bot.blockAt(pos)).filter(Boolean)
    .sort((a,b)=>{
      const score=t=>{
        const inside=plan&&t.position.x>plan.minX&&t.position.x<plan.maxX&&t.position.z>plan.minZ&&t.position.z<plan.maxZ&&t.position.y===plan.floorY+1;
        return (inside?0:100)+(bot.canSeeBlock(t)?0:20)+tableDistance(t);
      };
      return score(a)-score(b);
    });
  let table=null;
  const tableCandidates=houseStatus().complete?tables.filter(t=>plan&&t.position.x>plan.minX&&t.position.x<plan.maxX&&t.position.z>plan.minZ&&t.position.z<plan.maxZ&&t.position.y===plan.floorY+1):tables;
  for(const candidate of tableCandidates.slice(0,3)){
    throwIfCancelled(token);
    if(tableDistance(candidate)<=3.2&&bot.canSeeBlock(candidate)) return candidate;
    if(tableDistance(candidate)<=20&&await moveAdjacentToBlock(candidate.position,token)&&tableDistance(candidate)<=3.2&&bot.canSeeBlock(candidate)) return candidate;
    console.log('crafting table unreachable dist',tableDistance(candidate).toFixed(2),'table',candidate.position,'pos',bot.entity.position);
  }
  if(itemCount('crafting_table')===0) {
    const planks=bot.inventory.items().find(i=>i.name.endsWith('_planks'));
    if(!planks || itemCount(planks.name)<4) throw new Error('need 4 planks for table');
    await craftItemInternal('crafting_table',1,null,token);
  }
  const base=bot.entity.position.floored();
  const spots=[];
  if(plan&&isInsideHouse()){
    for(let x=plan.minX+1;x<plan.maxX;x++) for(let z=plan.minZ+1;z<plan.maxZ;z++) spots.push(new Vec3(x,plan.floorY+1,z));
  }
  for(const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,0,1],[-1,0,-1],[2,0,0],[-2,0,0],[0,0,2],[0,0,-2]]) spots.push(base.offset(dx,dy,dz));
  for(const pos of spots) {
    if(['air','cave_air','short_grass','fern','large_fern','snow'].includes(blockName(pos))) {
      throwIfCancelled(token); await placeItemAt('crafting_table',pos.x,pos.y,pos.z);
      table=bot.blockAt(pos);
      if(table&&table.name==='crafting_table'&&tableDistance(table)<=3.2) return table;
    }
  }
  throw new Error('no reachable place for crafting table');
}

async function craftWithTableManual(recipe,table,token){
  throwIfCancelled(token);
  // Hotbar ingredient stacks have repeatedly desynced in the crafting window.
  // Move recipe ingredients into the main inventory first.
  const ingredientIds=new Set((recipe.delta||[]).filter(x=>x.count<0).map(x=>x.id));
  for(const item of [...bot.inventory.items()].filter(i=>ingredientIds.has(i.type)&&i.slot>=36)){
    const empty=[...Array(27).keys()].map(i=>i+9).find(slot=>!bot.inventory.slots[slot]);
    if(empty===undefined) break;
    try{ await bot.moveSlotItem(item.slot,empty); await new Promise(r=>setTimeout(r,250)); }
    catch(e){ console.log('craft ingredient relocate fail',item.name,item.slot,'->',empty,String(e.message||e)); }
  }
  if(bot.currentWindow){ try{await bot.closeWindow(bot.currentWindow);}catch(_){} await new Promise(r=>setTimeout(r,500)); }
  clearControls(); try{bot.pathfinder.stop();}catch(_){}
  let window;
  if(table){ await bot.lookAt(table.position.offset(0.5,0.5,0.5),true); window=await withTimeout(bot.openBlock(table),8000,'open crafting table'); }
  else window=bot.inventory;
  try{
    await new Promise(r=>setTimeout(r,500));
    if(bot._syncWindow) await bot._syncWindow(window).catch(()=>{});
    console.log('craft manual window',window.type,'slots',window.slots.map((i,idx)=>i?`${idx}:${i.name}x${i.count}`:null).filter(Boolean).join(' '));
    const placements=[];
    if(recipe.inShape){
      for(let y=0;y<recipe.inShape.length;y++) for(let x=0;x<recipe.inShape[y].length;x++){
        const ingredient=recipe.inShape[y][x];
        if(ingredient&&ingredient.id!==-1) placements.push({ingredient,slot:table?1+x+3*y:1+x+2*y});
      }
    } else {
      let slot=1;
      for(const ingredient of (recipe.ingredients||[])){
        const n=Math.abs(ingredient.count||1);
        for(let i=0;i<n;i++) placements.push({ingredient,slot:slot++});
      }
    }
    for(const {ingredient,slot} of placements){
      throwIfCancelled(token);
      if(!window.selectedItem||window.selectedItem.type!==ingredient.id){
        const source=window.findInventoryItem(ingredient.id,ingredient.metadata);
        if(!source) throw new Error('missing ingredient in crafting window id='+ingredient.id);
        await bot.clickWindow(source.slot,0,0);
        await new Promise(r=>setTimeout(r,200));
      }
      await bot.clickWindow(slot,1,0);
      await new Promise(r=>setTimeout(r,200));
    }
    if(window.selectedItem){
      const back=window.findInventoryItem(window.selectedItem.type,window.selectedItem.metadata);
      const emptySlot=window.slots.findIndex((item,idx)=>idx>=window.inventoryStart&&idx<window.inventoryEnd&&!item);
      await bot.clickWindow(back?back.slot:emptySlot,0,0);
      await new Promise(r=>setTimeout(r,300));
    }
    if(bot._syncWindow) await bot._syncWindow(window).catch(()=>{});
    console.log('craft manual grid',window.slots.slice(0,10).map((i,idx)=>i?`${idx}:${i.name}x${i.count}`:null).filter(Boolean).join(' '));
    if(!window.slots[0]) throw new Error('crafting result slot empty');
    const resultName=window.slots[0].name;
    await bot.clickWindow(0,0,1); // shift-click result into inventory
    await new Promise(r=>setTimeout(r,700));
    if(bot._syncWindow) await bot._syncWindow(window).catch(()=>{});
    // Shift-click can be rejected by a stale window while ingredients are consumed.
    // Retrieve the result explicitly before closing instead of losing/desyncing it.
    if(window.slots[0]?.name===resultName&&!window.selectedItem){
      console.log('craft result still in slot after shift-click; retrieving manually',resultName);
      await bot.clickWindow(0,0,0);
      await new Promise(r=>setTimeout(r,300));
    }
    if(window.selectedItem){
      const emptySlot=window.slots.findIndex((item,idx)=>idx>=window.inventoryStart&&idx<window.inventoryEnd&&!item);
      const sameSlot=window.findInventoryItem(window.selectedItem.type,window.selectedItem.metadata)?.slot;
      const dest=emptySlot>=0?emptySlot:sameSlot;
      if(dest!==undefined&&dest>=0){ await bot.clickWindow(dest,0,0); await new Promise(r=>setTimeout(r,400)); }
    }
    if(bot._syncWindow) await bot._syncWindow(window).catch(()=>{});
  } finally {
    if(table){ try{ await bot.closeWindow(window); }catch(_){} }
    await new Promise(r=>setTimeout(r,400));
  }
}
let craftQueue=Promise.resolve();
function craftItem(name,count=1,table=undefined,token){
  const run=()=>craftItemInternal(name,count,table,token);
  const result=craftQueue.then(run,run);
  craftQueue=result.catch(()=>{});
  return result;
}
async function craftItemInternal(name,count=1,table=undefined,token){
  throwIfCancelled(token);
  const item=bot.registry.itemsByName[name]; if(!item) throw new Error('unknown item '+name);
  const allRecipes=bot.recipesAll(item.id,null,true).filter(r=>r.result&&r.result.id===item.id);
  const requiresTable=allRecipes.length>0&&allRecipes.every(r=>r.requiresTable);
  if(table===undefined && name!=='crafting_table') {
    try{ table=await ensureTable(token); }
    catch(e){ throwIfCancelled(token); if(requiresTable) throw e; table=null; }
  }
  if(table&&tableDistance(table)>3.2){
    if(!(await moveAdjacentToBlock(table.position,token))) throw new Error(`crafting table too far dist=${tableDistance(table).toFixed(2)}`);
  }
  let recipes=bot.recipesFor(item.id,null,1,table||null).filter(r=>r.result && r.result.id===item.id);
  if(!recipes.length) throw new Error('no recipe/materials for '+name);
  const recipeNames=r=>(r.delta||[]).map(x=>`${bot.registry.items[x.id]?.name||x.id}:${x.count}`).join(',');
  console.log('craft',name,'table',table?.position,'tableDist',table?tableDistance(table).toFixed(2):null,'recipes',recipes.length,'recipe',recipeNames(recipes[0]),'before',itemCount(name),'pos',bot.entity.position);
  for(let i=0;i<count;i++) {
    const startCount=itemCount(name);
    for(let attempt=0;attempt<3;attempt++) {
      throwIfCancelled(token);
      if(bot.currentWindow){ try{ await bot.closeWindow(bot.currentWindow); }catch(_){} await new Promise(r=>setTimeout(r,400)); }
      try{ bot.pathfinder.stop(); }catch(_){}
      clearControls();
      if(table&&tableDistance(table)>3.2) await moveAdjacentToBlock(table.position,token);
      recipes=bot.recipesFor(item.id,null,1,table||null).filter(r=>r.result && r.result.id===item.id);
      if(!recipes.length) throw new Error('no recipe/materials for '+name);
      const before=itemCount(name);
      const ingredientBefore=(recipes[0].delta||[]).filter(x=>x.count<0).reduce((a,x)=>a+bot.inventory.items().filter(i=>i.type===x.id).reduce((n,i)=>n+i.count,0),0);
      if(table) await bot.lookAt(table.position.offset(0.5,0.5,0.5),true);
      await new Promise(r=>setTimeout(r,250));
      await Promise.race([craftWithTableManual(recipes[0],table,token),new Promise((_,rej)=>setTimeout(()=>rej(new Error('craft timeout')),15000))]);
      throwIfCancelled(token);
      await new Promise(r=>setTimeout(r,1500));
      const ingredientAfter=(recipes[0].delta||[]).filter(x=>x.count<0).reduce((a,x)=>a+bot.inventory.items().filter(i=>i.type===x.id).reduce((n,i)=>n+i.count,0),0);
      console.log('crafted',name,itemCount(name),'attempt',attempt,'ingredients',ingredientBefore,'->',ingredientAfter,'tableDist',table?tableDistance(table).toFixed(2):null,'window',bot.currentWindow?.type||null);
      if(itemCount(name)>before) break;
      if(ingredientAfter<ingredientBefore){
        await pickupNearby(token).catch(e=>{throwIfCancelled(token);});
        for(let w=0;itemCount(name)<=before&&w<10;w++) await new Promise(r=>setTimeout(r,500));
        if(itemCount(name)>before) break;
        throw new Error('craft consumed materials but produced no '+name);
      }
      // No consumption means the table window/clicks were rejected (usually reach or stale window).
      if(bot.currentWindow){ try{ await bot.closeWindow(bot.currentWindow); }catch(_){} }
      await new Promise(r=>setTimeout(r,500));
      if(table) table=await ensureTable(token);
    }
    if(itemCount(name)<=startCount) throw new Error('craft produced no '+name+' (no material consumption; table/window sync)');
  }
  return {item:name,count:itemCount(name),inventory:invSummary()};
}
async function placeItemAt(name,x,y,z,purpose='') {
  if(!placementAllowed(name,purpose)) throw new Error('no-scaffold: placement forbidden for '+name+(purpose?' purpose='+purpose:''));
  const pos=new Vec3(x,y,z); const existing=bot.blockAt(pos);
  if(existing && !['air','cave_air','water','short_grass','grass','fern','large_fern','snow','pink_petals'].includes(existing.name)) {
    if(existing.name===name||(name.endsWith('_door')&&existing.name.endsWith('_door'))) return {ok:true,already:true};
    throw new Error('occupied by '+existing.name);
  }
  if(bot.currentWindow){ try{ await bot.closeWindow(bot.currentWindow); }catch(_){} await new Promise(r=>setTimeout(r,250)); }
  const equip=async()=>{
    for(let attempt=0;attempt<5&&bot.heldItem?.name!==name;attempt++){
      const item=bot.inventory.items().find(i=>i.name===name); if(!item) throw new Error('missing '+name);
      try{
        if(item.slot>=36&&item.slot<=44) bot.setQuickBarSlot(item.slot-36);
        else await bot.equip(item,'hand');
      }catch(e){ console.log('place equip retry',name,attempt,String(e.message||e)); }
      await new Promise(r=>setTimeout(r,400));
    }
    if(bot.heldItem?.name!==name) throw new Error('must be holding '+name+', held '+(bot.heldItem?.name||'none'));
  };
  await equip();
  const dirs=[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0],[0,-1,0]];
  const refs=dirs.map(d=>({d,ref:bot.blockAt(pos.offset(-d[0],-d[1],-d[2]))}))
    .filter(x=>x.ref&&x.ref.boundingBox==='block')
    .sort((a,b)=>bot.entity.position.distanceTo(a.ref.position.offset(.5,.5,.5))-bot.entity.position.distanceTo(b.ref.position.offset(.5,.5,.5)));
  const errors=[];
  for(const {d,ref} of refs){
    try{
      await equip(); clearControls(); try{bot.pathfinder.stop();}catch(_){}
      await bot.lookAt(ref.position.offset(.5,.5,.5),true);
      await Promise.race([bot.placeBlock(ref,new Vec3(d[0],d[1],d[2])),new Promise((_,rej)=>setTimeout(()=>rej(new Error('place timeout')),5000))]);
      await new Promise(r=>setTimeout(r,350));
      const after=blockName(pos);
      if(after===name||(name.endsWith('_door')&&after.endsWith('_door'))) return {ok:true,block:after};
      errors.push('ref '+ref.position+' face '+d+' now '+after);
    }catch(e){ errors.push('ref '+ref.position+' face '+d+': '+String(e.message||e)); await new Promise(r=>setTimeout(r,250)); }
  }
  throw new Error('placement failed '+name+' at '+x+','+y+','+z+': '+errors.join(' | '));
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
    || ((bot.food<=8||bot.health<=10) ? bot.inventory.items().find(i=>['mutton','porkchop','beef','chicken','rabbit','cod','salmon',...(bot.food<=4?['rotten_flesh']:[])].includes(i.name)) : null); // raw only as last resort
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
const chatCommandAt=new Map();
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
function chatReply(channel,username,message,opts={}) {
  const text=String(message).slice(0,220);
  const kind=opts.kind||'result';
  const key=[channel,username,kind,text].join('\u0000');
  const now=Date.now();
  const dedupeMs=opts.dedupeMs??(kind==='ack'?3000:10000);
  if(now-(chatReplyAt.get(key)||0)<dedupeMs) return Promise.resolve(false);
  chatReplyAt.set(key,now);
  const spacing=opts.priority?100:150;
  const reservedAt=Math.max(now,lastChatReplyAt+spacing);
  lastChatReplyAt=reservedAt;
  const delay=Math.max(0,reservedAt-now);
  return new Promise(resolve=>{
    setTimeout(()=>{
      try {
        if(channel==='whisper') bot.whisper(username,text);
        else bot.chat(text);
        const sentAt=Date.now();
        console.log('minecraft-chat-reply',JSON.stringify({time:new Date(sentAt).toISOString(),channel,username,message:text,kind,responseMs:opts.receivedAt?sentAt-opts.receivedAt:null,delayMs:delay}));
        resolve(true);
      } catch(e) {
        console.log('minecraft-chat-reply-failed',String(e.message||e));
        resolve(false);
      }
    },delay);
  });
}
function parseChatIntent(rawMessage,username,channel='chat',commandPrefix=false) {
  const raw=String(rawMessage||'').trim();
  const lower=raw.toLowerCase();
  const compact=lower.replace(/[\s　]+/g,'').replace(/[。．.!！?？、,，]/g,'');
  const botNames=[bot.username,'HelperBot','ボット','bot'].filter(Boolean).map(x=>String(x).toLowerCase());
  const addressed=commandPrefix || botNames.some(n=>compact.includes(n.replace(/[\s　]+/g,'')));
  const requestLike=commandPrefix || addressed || /(して|してください|ください|お願い|頼む|てほしい|なさい|しろ|来て|行って|待って|止まって|食べて|教えて|見せて|やめて|片付けて|捨てて|追いかけて|ついてきて|付いてきて)$/.test(compact) || /(して|ください|お願い|教えて|見せて|来て|行って|待って|止まって|食べて|やめて|片付けて|捨てて|追いかけて|ついてきて|付いてきて|掘って|壊して|使って|投げて|置いて|攻撃して|倒して|殺して|取って|出して|入れて|開けて|寝て|眠って)/.test(compact);
  const questionLike=/[?？]$/.test(raw) || /(教えて|見せて|何|どこ|どう|ですか|ますか|ある|いる|持って)/.test(compact);

  // Only messages beginning with half-width ! are instructions. Ordinary
  // chat (and whispers without !) are logged but never executed.
  if(!commandPrefix && !raw.startsWith('!')) return {intent:null,reason:'non-command',addressed:false,requestLike:false};
  if(raw.startsWith('/')) return {intent:'dangerous',reason:'server-command',addressed:true,requestLike:true};
  if(!commandPrefix && raw.startsWith('!')) {
    const body=raw.slice(1).trim();
    const parts=body.split(/\s+/).filter(Boolean);
    const cmd=(parts[0]||'').toLowerCase();
    const known=['help','status','stop','eat','poppy','goto','come','follow','unfollow','inventory','sleep','exit'];
    if(known.includes(cmd)) {
      parts.shift();
      if(cmd==='goto') {
        const nums=parts.map(Number);
        if(nums.length!==3 || nums.some(n=>!Number.isFinite(n))) return {intent:'ambiguous',reason:'goto-coordinates',addressed:true,requestLike:true};
        return {intent:'goto',args:{x:nums[0],y:nums[1],z:nums[2]},addressed:true,requestLike:true,compat:true};
      }
      if(cmd==='follow') return {intent:'follow',args:{target:parts[0]||username},addressed:true,requestLike:true,compat:true};
      return {intent:cmd,args:{},addressed:true,requestLike:true,compat:true};
    }
    // Natural language after !, e.g. !-176 66 254 / !x=0 y=64 z=0へ行って / !はい
    return parseChatIntent(body,username,channel,true);
  }

  const yes=/^(はい|うん|お願い|お願いします|そうして|やって|ok|オーケー)$/.test(compact);
  if(yes && pendingChatConfirm.has(username)) {
    const pending=pendingChatConfirm.get(username);
    if(Date.now()<pending.expiresAt) return {...pending.parsed,confirmed:true,addressed:true,requestLike:true};
    pendingChatConfirm.delete(username);
  }

  // Fast deterministic paths for common safe digging-job instructions.
  // These must not wait for the free AI queue.
  if(commandPrefix) {
    const hasCoord=/(x\s*=|y\s*=|z\s*=|-?\d+(?:\.\d+)?[\s,、\/-]+-?\d+(?:\.\d+)?[\s,、\/-]+-?\d+(?:\.\d+)?)/.test(lower);
    if(/(一度退出|退出して|退出してください|サーバーから抜けて|ログアウトして)/.test(compact)) return {intent:'exit',args:{},addressed:true,requestLike:true,fast:true};
    if(/足場/.test(compact)&&/(置かない|置くな|禁止|使わない|やめて|なしで)/.test(compact)) return {intent:'no_scaffold',args:{},addressed:true,requestLike:true,fast:true};
    if(/チェスト/.test(compact)&&/(入れなくていい|回収しなくていい|しまわなくていい|入れないで|回収しないで)/.test(compact)) return {intent:'no_chest',args:{},addressed:true,requestLike:true,fast:true};
    if(/(露天掘り|チャンク掘り|掘削)/.test(compact)&&/(止めて|停止|やめて|中断)/.test(compact)) return {intent:'dig_stop',args:{},addressed:true,requestLike:true,fast:true};
    if(!hasCoord&&(((/(露天掘り|チャンク掘り|掘削)/.test(compact)&&/(続けて|再開|開始|お願い)/.test(compact))||/(掘り続けて|掘削続けて)/.test(compact)))) return {intent:'dig_continue',args:{},addressed:true,requestLike:true,fast:true};
    if(/(水流エレベーター|水流|はしご|梯子)/.test(compact)&&/(使って|登って|登て|上がって|移動|お願い|来て|きて)/.test(compact)) return {intent:'vertical_recovery',args:{},addressed:true,requestLike:true,fast:true};
    if(/(こっちきて|こっち来て|ここきて|ここ来て|kite|きて|来て)/.test(compact)&&/(エレベータ|水流|はしご|梯子)/.test(compact)) return {intent:'come_elevator',args:{},addressed:true,requestLike:true,fast:true};
    if(/^(こっちきて|こっち来て|ここきて|ここ来て|kite|きて)$/.test(compact)) return {intent:'come',args:{},addressed:true,requestLike:true,fast:true};
    if(/(上に来て|上にきて|上がってきて|上がって来て|登ってきて|登って来て)/.test(compact)) return {intent:'vertical_recovery',args:{},addressed:true,requestLike:true,fast:true};
    if(/(死なない|落ちても大丈夫|落下しても大丈夫|そのまま落ちて)/.test(compact)) return {intent:'fall_ok',args:{},addressed:true,requestLike:true,fast:true};
    if(/(進捗|どこまで掘|掘削状況|あと何|残り)/.test(compact)) return {intent:'dig_status',args:{},addressed:true,requestLike:true,fast:true};
  }

  // Open-pit specification via ! chat. Record it first; digging starts only
  // after range/depth/storage and tools/food are confirmed.
  if(commandPrefix && /(露天掘り|チャンク掘り|掘る範囲|範囲|深さ|保管先|ブロック壊して|掘って|掘る)/.test(compact)) {
    const triples=[];
    const xyzRe=/x\s*=\s*(-?\d+(?:\.\d+)?)[\s,、]+y\s*=\s*(-?\d+(?:\.\d+)?)[\s,、]+z\s*=\s*(-?\d+(?:\.\d+)?)/gi;
    let tm;
    while((tm=xyzRe.exec(lower))!==null) triples.push({x:Number(tm[1]),y:Number(tm[2]),z:Number(tm[3])});
    if(!triples.length) {
      const nums=(lower.match(/-?\d+(?:\.\d+)?/g)||[]).map(Number);
      for(let i=0;i+2<nums.length;i+=3) triples.push({x:nums[i],y:nums[i+1],z:nums[i+2]});
    }
    if(triples.length) return {intent:'ai_review',args:{raw,triples,kind:'dig_spec'},addressed:true,requestLike:true};
    return {intent:'ai_review',args:{raw,kind:'dig_spec_incomplete'},addressed:true,requestLike:true};
  }
  const poppyIntent=/ポピー/.test(compact) && /(処理|片付|捨|取|回収|集め|チェスト)/.test(compact);
  // Chat coordinates take priority for the open-pit job. Accept a bare
  // coordinate as a destination after confirmation, including messages that
  // mention digging; range/depth/storage are confirmed separately.
  let earlyCoord=null;
  let earlyMatch=lower.match(/x\s*=\s*(-?\d+(?:\.\d+)?)[\s,、]+y\s*=\s*(-?\d+(?:\.\d+)?)[\s,、]+z\s*=\s*(-?\d+(?:\.\d+)?)/);
  if(!earlyMatch) earlyMatch=lower.match(/(-?\d+(?:\.\d+)?)[\s,、\/]+(-?\d+(?:\.\d+)?)[\s,、\/]+(-?\d+(?:\.\d+)?)/);
  if(earlyMatch) earlyCoord={x:Number(earlyMatch[1]),y:Number(earlyMatch[2]),z:Number(earlyMatch[3])};
  if(earlyCoord && /(行って|移動|向かって|来て|進んで|目指して|集合|目的地|場所|座標|露天掘り|チャンク掘り|掘って|掘る|goto)/.test(compact)) {
    if(![earlyCoord.x,earlyCoord.y,earlyCoord.z].every(Number.isFinite) || earlyCoord.y<-64 || earlyCoord.y>320) return {intent:'ambiguous',reason:'goto-coordinates',addressed,requestLike:true};
    if(/(行って|移動|向かって|来て|進んで|目指して|集合|goto)/.test(compact)) return {intent:'goto',args:earlyCoord,addressed,requestLike:true};
    return {intent:'ambiguous',reason:'goto-confirm',args:earlyCoord,addressed,requestLike:true};
  }
  const dangerous=
    /(掘って|掘り|採掘|壊して|破壊|設置して|ブロック置|置いてください|攻撃|倒して|殺して|エンダーパール.*(使|投げ)|テレポート|tpして|opください|サーバーコマンド|コマンド実行)/.test(compact) ||
    (/(捨てて|投げて|落として)/.test(compact) && !poppyIntent) ||
    (/チェスト/.test(compact) && /(取って|出して|入れて|開けて)/.test(compact) && !poppyIntent);
  if(dangerous && requestLike) return {intent:'ai_review',args:{raw,kind:'safety_review'},reason:'safety-review',addressed,requestLike};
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
  if(coord) return {intent:'ambiguous',reason:'goto-confirm',args:coord,addressed,requestLike:true};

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
  if(/(ベッドで寝|ベッド.*寝て|ベットで寝|ベット.*寝て|夜.*寝て|寝てください|寝てほしい|眠って|就寝して)/.test(compact) || compact==='寝て') return {intent:'sleep',args:{},addressed,requestLike:true};
  if(/(こっち来て|こっちへ来て|私のところへ来て|僕のところへ来て|俺のところへ来て|ここへ来て|ここに来て|来てください)/.test(compact)) return {intent:'come',args:{},addressed,requestLike:true};
  if(/(止まって|止まれ|ストップ|待機して|その場で待|待ってて|待っていて)/.test(compact) || compact==='待って') return {intent:'stop',args:{},addressed,requestLike:true};
  if(/(何ができる|使い方|ヘルプ|コマンド教えて|できること教えて)/.test(compact)) return {intent:'help',args:{},addressed,requestLike:true};
  if(/(持ち物|インベントリ|所持品|何持って|何を持って)/.test(compact) && (questionLike||requestLike)) return {intent:'inventory',args:{},addressed,requestLike:true};
  if(/(食べて|食事して|ご飯食べて|ごはん食べて|空腹だよ.*食|お腹空いた.*食)/.test(compact)) return {intent:'eat',args:{},addressed,requestLike:true};
  if(/(今どこ|どこにいる|状態教えて|状態は|ステータス|hpは|体力は|空腹は|お腹は|座標教えて|座標は)/i.test(compact) && (questionLike||requestLike)) return {intent:'status',args:{},addressed,requestLike:true};
  if(/ポピー/.test(compact) && (addressed||questionLike)) return {intent:'ambiguous',reason:'poppy-confirm',addressed,requestLike};
  if(addressed && requestLike) return {intent:'ai_review',args:{raw,kind:'natural_language'},addressed,requestLike};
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
  const dig=autopilot.skills?.find(x=>x.name==='chunk_dig'&&x.status==='running');
  if(dig){ autopilot.memory={...(autopilot.memory||{}),chunkDigAuto:false}; try{ cancelSkill(dig.id,'chat stop'); }catch(_){} recordOpt('chatStopCancelsDig'); }
  autopilot.goal={type:'idle'}; autopilot.currentTaskId=null; autopilot.tasks=[];
  autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.pathKey='';
  clearControls(); try{bot.pathfinder.stop();}catch(_){}
  apAction('idle-only','standing still');
}
async function handleChatCommand(channel,username,message) {
  const receivedAt=Date.now();
  if(!cfg.idleOnly || username===bot.username) return;
  const rawMessage=String(message||'').trim();
  if(rawMessage.startsWith('!')) {
    const dupKey=[channel,username,rawMessage.toLowerCase().replace(/[\s　]+/g,'').replace(/[。．.!！?？、,，]/g,'')].join('\u0000');
    if(receivedAt-(chatCommandAt.get(dupKey)||0)<3000) {
      chatLog(channel,username,message,{intent:null,reason:'duplicate-suppressed',receivedAt,duplicate:true});
      console.log('minecraft-chat-duplicate-suppressed',JSON.stringify({channel,username,message,receivedAt}));
      return;
    }
    chatCommandAt.set(dupKey,receivedAt);
  }
  const parsed=parseChatIntent(message,username,channel);
  chatLog(channel,username,message,{intent:parsed.intent,args:parsed.args||null,reason:parsed.reason||null,addressed:!!parsed.addressed,receivedAt,fast:!!parsed.fast});
  if(!parsed.intent) return;
  recordOpt('chatIntent:'+(parsed.intent||'none')); if(parsed.fast) recordOpt('chatFast'); if(parsed.intent==='ai_review') recordOptFailure('chat ai_review');
  const needsAck=['ai_review','dangerous','unknown','eat','sleep','poppy','vertical_recovery','come_elevator'].includes(parsed.intent);
  let ackAt=null;
  if(needsAck) {
    const ackText=['ai_review','dangerous','unknown'].includes(parsed.intent)?'受付しました。確認します。':'受付しました。実行します。';
    await chatReply(channel,username,ackText,{priority:true,kind:'ack',receivedAt});
    ackAt=Date.now();
  }
  if(parsed.intent==='ambiguous') {
    if(parsed.reason==='poppy-confirm') {
      pendingChatConfirm.set(username,{parsed:{intent:'poppy',args:{}},expiresAt:Date.now()+30000});
      await chatReply(channel,username,'ポピー処理をしますか？「!はい」で実行します');
    } else if(parsed.reason==='goto-confirm') {
      pendingChatConfirm.set(username,{parsed:{intent:'goto',args:parsed.args},expiresAt:Date.now()+30000});
      await chatReply(channel,username,`座標(${parsed.args.x},${parsed.args.y},${parsed.args.z})へ移動しますか？「!はい」で実行します`);
    } else if(parsed.reason==='dig-spec') {
      await chatReply(channel,username,'掘る範囲を指定してください。例: !露天掘り x=-180 y=66 z=250 から x=-160 y=60 z=270 保管チェスト x=-192 y=68 z=257');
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
  if(parsed.intent==='ai_review' || parsed.intent==='dangerous' || parsed.intent==='unknown') {
    const entry={id:'ai-'+Date.now()+'-'+Math.random().toString(36).slice(2,8),time:new Date(receivedAt).toISOString(),receivedAt,ackAt,ackMs:ackAt?ackAt-receivedAt:null,channel,username,message,kind:parsed.args?.kind||parsed.intent,args:parsed.args||null,status:'pending-ai'};
    autopilot.aiChatQueue=[...(autopilot.aiChatQueue||[]),entry].slice(-100);
    try{ fs.appendFileSync('ai_chat_queue.jsonl',JSON.stringify(entry)+'\n'); }catch(e){ console.log('ai queue write fail',String(e.message||e)); }
    console.log('minecraft-ai-queue',JSON.stringify(entry));
    return;
  }
  try {
    switch(parsed.intent) {
      case 'dig_spec_legacy': {
        autopilot.digSpec={time:new Date().toISOString(),channel,username,raw:parsed.args.raw,triples:parsed.args.triples};
        console.log('minecraft-dig-spec',JSON.stringify(autopilot.digSpec));
        const t=parsed.args.triples.map(v=>`(${v.x},${v.y},${v.z})`).join(' / ');
        await chatReply(channel,username,`露天掘り指定を記録しました: ${t}。開始前に範囲・深さ・保管先とツールを確認します。まだ掘りません`);
        return;
      }
      case 'exit': {
        await chatReply(channel,username,'了解しました。一度退出します。',{priority:true,kind:'result',receivedAt});
        clearControls(); try{bot.pathfinder.stop();}catch(_){}
        setTimeout(()=>process.exit(0),700);
        return;
      }
      case 'no_scaffold': {
        cfg.noScaffold=true;
        try{ fs.writeFileSync('no_scaffold.flag',''); }catch(_){}
        await chatReply(channel,username,'了解しました。足場は置かず、水流エレベーター・はしご・既存地形だけを使います。届かないセルはスキップします。',{priority:true,kind:'result',receivedAt});
        return;
      }
      case 'no_chest':
      case 'dig_continue': {
        if(parsed.intent==='no_chest') {
          try{ fs.writeFileSync('no_chest.flag',''); }catch(_){}
          autopilot.memory={...(autopilot.memory||{}),chunkDigNoChest:true,chunkDigAuto:true};
        } else {
          autopilot.memory={...(autopilot.memory||{}),chunkDigAuto:true};
        }
        saveAutopilotState();
        chunkDigAutoLastStartAt=0;
        const running=autopilot.skills.some(x=>x.name==='chunk_dig'&&x.status==='running');
        if(!running) { try{ chunkDigAutoTick(); }catch(e){ console.log('chat dig continue tick fail',String(e.message||e)); } }
        await chatReply(channel,username,parsed.intent==='no_chest'?'了解しました。チェストへは入れず、露天掘りを続けます。':'了解しました。露天掘りを続けます。',{priority:true,kind:'result',receivedAt});
        return;
      }
      case 'dig_stop': {
        autopilot.memory={...(autopilot.memory||{}),chunkDigAuto:false};
        saveAutopilotState();
        const running=autopilot.skills.find(x=>x.name==='chunk_dig'&&x.status==='running');
        if(running) cancelSkill(running.id,'chat dig stop');
        stopChatMovement();
        await chatReply(channel,username,'了解しました。掘削を止めて待機します。',{priority:true,kind:'result',receivedAt});
        return;
      }
      case 'dig_status': {
        const st=chunkDigLoadState();
        const txt=st?`露天掘り y=${st.yTop}〜${st.yBottom}層 ${st.nextIndex}/1024（掘削${st.dug}・スキップ${st.skipped}）現在(${Math.round(bot.entity.position.x)},${Math.round(bot.entity.position.y)},${Math.round(bot.entity.position.z)}) HP${bot.health} 空腹${bot.food}`:'露天掘りの状態がありません';
        await chatReply(channel,username,txt,{priority:true,kind:'result',receivedAt});
        return;
      }
      case 'fall_ok': {
        await chatReply(channel,username,'了解しました。落下しても大丈夫とのことなので、そのまま作業を続けます。HPは確認しながら進めます。',{priority:true,kind:'result',receivedAt});
        const running=autopilot.skills.some(x=>x.name==='chunk_dig'&&x.status==='running');
        if(!running&&autopilot.memory?.chunkDigAuto!==false){ chunkDigAutoLastStartAt=0; try{ chunkDigAutoTick(); }catch(_){} }
        return;
      }
      case 'come_elevator': {
        const entity=bot.players[username]?.entity;
        if(entity?.position){
          const dig=autopilot.skills.find(x=>x.name==='chunk_dig'&&x.status==='running');
          if(dig){ autopilot.memory={...(autopilot.memory||{}),chunkDigAuto:false}; cancelSkill(dig.id,'chat come_elevator'); }
          autopilot.goal={type:'goto',x:entity.position.x,y:entity.position.y,z:entity.position.z,range:2,notify:{channel,username},deadline:Date.now()+300000,lastMoveAt:Date.now(),lastPos:bot.entity.position.clone()};
          autopilot.currentTaskId=null; autopilot.tasks=[]; autopilot.pathKey='';
          await chatReply(channel,username,'了解しました。あなたの位置へ向かいます。足場は置きません。',{priority:true,kind:'result',receivedAt});
          return;
        }
        await chatReply(channel,username,'あなたの位置が見えません。水流エレベーターで上へ行きます。',{priority:true,kind:'result',receivedAt});
        const dig2=autopilot.skills.find(x=>x.name==='chunk_dig'&&x.status==='running');
        if(dig2){ autopilot.memory={...(autopilot.memory||{}),chunkDigAuto:false}; cancelSkill(dig2.id,'chat come_elevator'); await new Promise(r=>setTimeout(r,800)); }
        const wr=await waterVerticalMove(64,null).catch(e=>({ok:false,error:String(e.message||e)}));
        await chatReply(channel,username,wr.ok?'水流エレベーターで上まで来ました。':'水流エレベーターだけでは上まで届きませんでした。座標を!付きで教えてください。',{priority:true,kind:'result',receivedAt});
        return;
      }
      case 'vertical_recovery': {
        const runningDig=autopilot.skills.find(x=>x.name==='chunk_dig'&&x.status==='running');
        if(runningDig) {
          // Actually interrupt digging, go up, then resume digging.
          await chatReply(channel,username,'了解しました。掘削を止めて水流エレベーター・はしごで上へ行きます。終わったら掘削を再開します。',{priority:true,kind:'result',receivedAt});
          cancelSkill(runningDig.id,'chat vertical_recovery');
          await new Promise(r=>setTimeout(r,800));
          const st0=chunkDigLoadState();
          const ty=st0?st0.yTop+1:64;
          let ok2=bot.entity.position.y>=ty-1;
          if(!ok2){ const lad=await chunkDigLadderClimb(null,ty).catch(()=>({ok:false})); ok2=!!lad.ok||bot.entity.position.y>=ty-1; }
          if(!ok2){ const wr2=await waterVerticalMove(Math.max(ty,64),null).catch(e=>({ok:false,error:String(e.message||e)})); ok2=!!wr2.ok||bot.entity.position.y>=ty-1; }
          await chatReply(channel,username,ok2?'上へ移動しました。掘削を再開します。':'水流・はしご・既存地形だけでは上がれませんでした。掘削を再開します。',{priority:true,kind:'result',receivedAt});
          autopilot.memory={...(autopilot.memory||{}),chunkDigAuto:true}; saveAutopilotState();
          chunkDigAutoLastStartAt=0; try{ chunkDigAutoTick(); }catch(_){}
          return;
        }
        const st=chunkDigLoadState();
        const targetY=st?(bot.entity.position.y<st.yBottom+1?st.yBottom+1:st.yTop+1):bot.entity.position.y;
        let ok=Math.abs(bot.entity.position.y-targetY)<=1.5;
        if(!ok&&bot.entity.position.y<targetY-1) {
          const ladder=await chunkDigLadderClimb(null,targetY).catch(e=>({ok:false,error:String(e.message||e)}));
          ok=!!ladder.ok||bot.entity.position.y>=targetY-1;
          if(!ok) { const wr=await waterVerticalMove(targetY,null).catch(e=>({ok:false,error:String(e.message||e)})); ok=!!wr.ok||bot.entity.position.y>=targetY-1; }
        } else if(!ok&&bot.entity.position.y>targetY+1) {
          const wr=await waterVerticalMove(targetY,null).catch(e=>({ok:false,error:String(e.message||e)}));
          ok=!!wr.ok||Math.abs(bot.entity.position.y-targetY)<=2.5;
        }
        await chatReply(channel,username,ok?'水流エレベーター・はしご・既存地形で移動しました。':'水流エレベーター・はしご・既存地形だけでは届きませんでした。足場は置きません。',{priority:true,kind:'result',receivedAt});
        return;
      }
      case 'help':
        await chatReply(channel,username,'指示は文頭に半角!を付けてください。例: !状態教えて / !こっち来て / !止まって / !x=-176 y=66 z=254へ行って');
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
        const digRun=autopilot.skills.find(x=>x.name==='chunk_dig'&&x.status==='running');
        if(digRun){ autopilot.memory={...(autopilot.memory||{}),chunkDigAuto:false}; cancelSkill(digRun.id,'chat move'); recordOpt('chatMoveCancelsDig'); }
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
    const names=req.names?new Set(req.names):(req.name?new Set([req.name]):null);
    return Object.values(bot.entities).filter(e=>e&&e.position&&e!==bot.entity&&(['mob','animal','hostile','passive'].includes(e.type))&&(!names||names.has(e.name)))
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
  const tod=bot.time?.timeOfDay??0;
  if(['spider','cave_spider'].includes(e.name)&&tod>=1000&&tod<12000) return dist<=2.5&&dy<=2;
  return dist<=12&&dy<=3.5&&(horizontal<=3||hasLineOfSight(e));
}
function nearestThreat(){ return nearestEntity(e=>isThreat(e)); }
function nearestHostileDistance(){
  if(!bot.entity?.position) return 999;
  let best=999;
  for(const e of Object.values(bot.entities||{})){
    if(!e?.position||!HOSTILES.has(e.name)) continue;
    if(Math.abs(e.position.y-bot.entity.position.y)>6) continue;
    const d=e.position.distanceTo(bot.entity.position);
    const tod=bot.time?.timeOfDay??0;
    if(['spider','cave_spider'].includes(e.name)&&tod>=1000&&tod<12000&&d>3) continue;
    best=Math.min(best,d);
  }
  return best;
}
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
  if((autopilot.status!==status || autopilot.lastAction!==action) && Date.now()-(autopilot.lastActionLogAt||0)>2000){ autopilot.lastActionLogAt=Date.now();
    console.log('autopilot',status,action,'pos',bot.entity?.position,'hp',bot.health,'food',bot.food,'time',bot.time?.timeOfDay);
  }
  autopilot.status=status; autopilot.lastAction=action; autopilot.lastActionAt=Date.now();
}

// ===== Priority 1-3: emergency control, unified execution units, conditional retry =====
const SAFE_SKILLS=new Set(['go_home','sleep','eat','deposit_chest']);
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
  const table={go_home:homeEta+30,sleep:Math.max(60,ti.secToDawn||300),eat:30,hunt_sheep:210,hunt_food:180,gather_wood:150,gather_stone:180,craft_tools:210,build_house:300,build_stairs:180,make_bed:90,deposit_chest:90,mine_iron:240,build_gate:120,enter_nether:180,goto:120,chunk_dig:600,hunt:180,home:homeEta+30,follow:180,skill:180};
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
  for(const rec of Object.values(autopilot.memory.retry.cooldowns)) if(rec.class==='hostile'&&rec.updatedAt&&rec.retryAt>rec.updatedAt+300000) rec.retryAt=rec.updatedAt+300000;
  return autopilot.memory.retry;
}
function classifyFailureReason(reason,skillName=''){
  const r=String(reason||'').toLowerCase();
  if(/night|sunset|head-home|return deadline|shelter|dawn/.test(r)) return 'night';
  if(/hostile|flee|danger|enemy|creeper|zombie|skeleton|spider/.test(r)) return 'hostile';
  if(/hp-critical|food-critical/.test(r)) return 'critical';
  if(/home-distance|stagnation/.test(r)) return 'hostile';
  if(/placement failed|server refused to place|must be holding/.test(r)) return 'placement';
  if(/missing|need .*wool|need .*planks|no recipe|materials|obsidian|flint|deferred safety|no chest/.test(r)) return 'material';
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
  if(cls==='placement'){
    baseCooldownMs=30000; fallback='gather_wood'; next.nearHomeOnly=true;
  } else if(cls==='material'){
    baseCooldownMs=60000;
    if(/planks=0|wooden_pickaxe|need .*planks/.test(String(reason).toLowerCase())) fallback='gather_wood';
    else if(/cobble|stone|furnace/.test(String(reason).toLowerCase())) fallback='gather_stone';
    else if(/wool|sheep/.test(String(reason).toLowerCase())) fallback='hunt_sheep';
    else if(skillName==='build_house'||skillName==='build_stairs') fallback='gather_wood';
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
    if(/no-prey/.test(String(reason).toLowerCase())&&(skillName==='hunt_food'||skillName==='hunt_sheep')){
      baseCooldownMs=60000; fallback='gather_wood'; next.count=1;
      next.searchRadius=Math.min(64,Math.max(36,(prev.searchRadius||24)+12));
      next.nearHomeOnly=true; next.recovery=false;
    } else {
      baseCooldownMs=120000; fallback='go_home';
      if(next.count) next.count=Math.max(1,Math.ceil(next.count/2));
      next.searchRadius=Math.max(16,Math.floor((prev.searchRadius||32)/2));
      next.maxDistance=Math.max(12,Math.floor((prev.maxDistance||32)/2));
      next.nearHomeOnly=true;
    }
  } else if(cls==='critical'){
    baseCooldownMs=60000; fallback='go_home'; next.count=1; next.searchRadius=24; next.nearHomeOnly=true; next.recovery=true;
  } else if(cls==='cancelled'){
    baseCooldownMs=30000; fallback='go_home';
  }
  const multiplier=cls==='night'?1:Math.min(16,Math.pow(2,failures-1));
  const cooldownMs=Math.min(cls==='night'?7200000:cls==='night'?1800000:300000,baseCooldownMs*multiplier);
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
  for(let k=0;k<8;k++){
    const ang=k*Math.PI/4;
    for(const radius of [5,10]){
      const raw={x:p.x+Math.cos(ang)*radius,y:p.y,z:p.z+Math.sin(ang)*radius};
      const cand=clampHomeTarget(raw,44);
      const vc=(typeof voxelCell==='function')?voxelCell(Math.floor(cand.x),Math.floor(cand.z),p.y):null;
      if(!vc||vc.cost>=100||vc.water) continue;
      let plan=null; try{ plan=(typeof planAStar==='function')?planAStar(cand,{quiet:true}):null; }catch(_){}
      const planLen=plan&&plan.waypoints?plan.waypoints.length:999;
      const homeDist=autopilot.home?Math.hypot(cand.x-autopilot.home.x,cand.z-autopilot.home.z):radius;
      if(homeDist>homeDistNow+1) continue; if(autopilot.home&&cand.x>autopilot.home.x+3&&vc.y<autopilot.home.y-2) continue;
      const progress=homeDistNow-homeDist;
      const score=(planLen>=999?10000:planLen*2)+homeDist*6-progress*6+(vc.cost||0)+Math.abs(vc.y-p.y)*20;
      if(!best||score<best.score) best={dest:cand,score,planLen,homeDist,angle:ang,radius};
    }
  }
  return best;
}
function criticalFoodRecoveryAllowed(st){
  return !!st&&!st.night&&st.hp>6&&st.food<=4&&st.foodItems===0&&st.hostileDist>16&&st.secToNight>150&&st.homeDist!==null&&st.homeDist<=24;
}
function emergencyReasonsForState(st){
  const reasons=[];
  if(!st||st.idleOnly||st.sleeping||st.dead) return reasons;
  const atHome=!!st.insideHouse||(st.homeDist!==null&&st.homeDist<=4.5);
  const recoveryAllowed=!st.night&&((st.hostileDist>16&&(atHome||(st.recoveryActive&&st.homeDist!==null&&st.homeDist<=24)))||(st.recoveryActive&&st.homeDist!==null&&st.homeDist<=8&&st.hp>6));
  if(st.hostileDist<=12&&st.hp<=10) reasons.push('hostile-low-hp');
  if(st.hp<=6&&!recoveryAllowed) reasons.push('hp-critical');
  if(st.food<=4&&!recoveryAllowed) reasons.push('food-critical');
  if(st.night&&!st.insideHouse&&(st.homeDist===null||st.homeDist>4.5||st.bedDist===null||st.bedDist>4.5||st.activeNonSafe)) reasons.push('night-away-from-bed');
  if(!st.night&&!st.insideHouse&&st.homeDist>4.5&&st.homeEtaSec!==null&&st.secToNight<=st.homeEtaSec+45) reasons.push('sunset-return-deadline');
  const limit=(st.hp<=10||st.food<=8)?32:((st.secToNight>300&&st.hp>14&&st.food>10)?64:44);
  if(st.homeDist!==null&&st.homeDist>limit&&st.activeNonSafe) reasons.push('home-distance-limit');
  if(st.dangerScore>=70&&!recoveryAllowed) reasons.push('danger-score');
  if(st.stagnantSec>=45&&st.activeNonSafe&&!st.insideHouse&&st.homeDist>4.5) reasons.push('stagnation');
  if(st.stagnantSec>=30&&st.returnActive&&!st.insideHouse&&st.homeDist>4.5) reasons.push('return-stagnation');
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
    if(!activeNonSafe||isInsideHouse()){ m.lastPos={x:p.x,z:p.z}; m.lastMoveAt=now; }
  }
  const stagnantSec=autopilot.emergencyMonitor?Math.round((now-autopilot.emergencyMonitor.lastMoveAt)/1000):0;
  return {idleOnly:cfg.idleOnly,sleeping:!!bot.isSleeping,dead:bot.health<=0,hp:bot.health,food:bot.food,
    night:ti.night,secToNight:ti.secToNight,secToDawn:ti.secToDawn,homeDist,bedDist,homeEtaSec:ti.homeEtaSec,
    hostileDist:hostile&&p?hostile.position.distanceTo(p):999,hostileName:hostile?.name||null,
    dangerScore:dg.score,dangerReasons:dg.reasons,activeNonSafe,recoveryActive,returnActive,stagnantSec,insideHouse:!!(autopilot.home&&isInsideHouse()),timeInfo:ti,dangerInfo:dg};
}
function returnInProgress(){
  const cur=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId&&t.status==='running');
  return !!(autopilot.emergency?.active||(cur&&isSafeTask(cur)&&(cur.priority>=90||cur.skillName==='sleep'))||(autopilot.goal?.type==='home'&&autopilot.emergency));
}
async function scaffoldSelfEscape(reason='return-stagnation'){
  if(noScaffold()) return false;
  if(autopilot.scaffoldBusy||Date.now()-(autopilot.lastScaffoldAt||0)<30000) return false;
  const item=bot.inventory.items().find(i=>['dirt','cobblestone','oak_planks','spruce_planks'].includes(i.name));
  if(!item||!bot.entity?.position||!bot.entity.onGround) return false;
  autopilot.scaffoldBusy=true; autopilot.lastScaffoldAt=Date.now();
  try{
    const before=bot.entity.position.clone();
    await bot.equip(item,'hand');
    bot.setControlState('jump',true);
    await new Promise(r=>setTimeout(r,250));
    const bp=bot.entity.position.floored();
    const ref=bot.blockAt(bp.offset(0,-1,0));
    if(ref&&ref.boundingBox==='block'){ await bot.placeBlock(ref,new Vec3(0,1,0)); registerScaffold(bp.x,bp.y,bp.z,mat.name,'chest-climb-pillar'); }
    bot.setControlState('jump',false);
    await new Promise(r=>setTimeout(r,300));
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
  const atHome=!!st.insideHouse||(st.homeDist!==null&&st.homeDist<=4.5);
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
    if(!noScaffold()&&bot.inventory.items().some(i=>['dirt','cobblestone','oak_planks','spruce_planks'].includes(i.name))){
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
  check('sunset-deadline',emergencyReasonsForState({...base,secToNight:100,homeEtaSec:60}).includes('sunset-return-deadline'));
  check('home-limit',emergencyReasonsForState({...base,homeDist:65}).includes('home-distance-limit'));
  check('healthy-daylight-home-50-ok',!emergencyReasonsForState({...base,homeDist:50}).includes('home-distance-limit'));
  check('stagnation',emergencyReasonsForState({...base,stagnantSec:45}).includes('stagnation'));
  check('return-stagnation',emergencyReasonsForState({...base,activeNonSafe:false,returnActive:true,stagnantSec:30}).includes('return-stagnation'));
  check('recovery-at-home-no-emergency',emergencyReasonsForState({...base,hp:6,food:4,homeDist:1,bedDist:1,dangerScore:75}).length===0);
  check('recovery-hunt-within-24-no-emergency',emergencyReasonsForState({...base,hp:8,food:4,homeDist:12,bedDist:12,dangerScore:60,recoveryActive:true}).length===0);
  check('critical-food-hunt-allowed',criticalFoodRecoveryAllowed({night:false,hp:18,food:1,foodItems:0,hostileDist:22,secToNight:400,homeDist:3}));
  check('critical-food-hunt-blocked-low-hp',!criticalFoodRecoveryAllowed({night:false,hp:4,food:1,foodItems:0,hostileDist:22,secToNight:400,homeDist:3}));
  check('critical-food-hunt-blocked-night',!criticalFoodRecoveryAllowed({night:true,hp:18,food:1,foodItems:0,hostileDist:22,secToNight:0,homeDist:3}));
  check('classify-critical',classifyFailureReason('emergency:food-critical','hunt_food')==='critical');
  check('classify-material',classifyFailureReason('missing materials cobble=2','craft_tools')==='material');
  check('classify-unreachable',classifyFailureReason('prey unreachable','hunt_food')==='unreachable');
  check('classify-night',classifyFailureReason('emergency:night-away-from-bed','hunt_food')==='hostile'||classifyFailureReason('night return','hunt_food')==='night');
  const timeoutPlan=retryPlanForFailure('hunt_food','timeout',{count:4,searchRadius:32},{failures:2,now:1000});
  check('timeout-retry-reduces-target',timeoutPlan.nextParams.count===2&&timeoutPlan.nextParams.searchRadius===16&&timeoutPlan.cooldownMs===240000,timeoutPlan);
  const materialPlan=retryPlanForFailure('craft_tools','missing materials cobble=2',{},{failures:1,now:1000});
  check('material-fallback-collect',materialPlan.fallbackAction==='gather_stone',materialPlan);
  const woodMaterialPlan=retryPlanForFailure('craft_tools','missing materials cobble=0 planks=0',{},{failures:1,now:1000});
  check('material-no-planks-fallback-wood',woodMaterialPlan.fallbackAction==='gather_wood',woodMaterialPlan);
  const nightPlan=retryPlanForFailure('hunt_food','night return',{},{failures:1,now:1000,night:true,secToDawn:500});
  check('night-cooldown-until-dawn',nightPlan.fallbackAction==='sleep'&&nightPlan.cooldownMs===560000,nightPlan);
  check('hostile-cooldown-capped',retryPlanForFailure('gather_wood','emergency:hostile-low-hp',{},{failures:5,now:1000}).cooldownMs===300000);
  check('no-chest-material-fallback',retryPlanForFailure('deposit_chest','no chest there',{},{failures:1,now:1000}).fallbackAction==='gather_wood');
  const hp=housePlan({x:-69,y:70,z:-78}); check('house-plan-geometry',hp.minX===-72&&hp.maxX===-68&&hp.minZ===-78&&hp.maxZ===-74&&hp.floorY===69&&hp.roofY===73&&hp.door.x===-69&&hp.door.z===-74,hp);
  check('house-required-cells',houseRequiredCells(hp).length===98,houseRequiredCells(hp).length);
  check('paused-expiry',isPausedExpired({status:'paused',pauseExpiresAt:1000},1000)&&isPausedExpired({status:'paused',pauseExpiresAt:999999},1000,'dawn'));
  return {ok:tests.every(t=>t.ok),tests};
}

let cachedMovements=null;
function getMovements(){
  if(cachedMovements) return cachedMovements;
  const movements=new Movements(bot);
  movements.canDig=false; movements.allowParkour=false; movements.allowSprinting=!cfg.idleOnly;
  movements.maxDropDown=cfg.chunkDig?1:3; movements.digCost=1000; movements.placeCost=1000;
  movements.liquidCost=50; movements.entityCost=10; movements.canOpenDoors=!cfg.idleOnly;
  for(const n of ['lava','fire','cobweb','sweet_berry_bush']) if(bot.registry.blocksByName[n]) movements.blocksToAvoid.add(bot.registry.blocksByName[n].id);
  for(const b of Object.values(bot.registry.blocksByName)) if(b.name.endsWith('_leaves')||b.name.endsWith('_log')) movements.blocksCantBreak.add(b.id);
  if(typeof autopilot!=='undefined' && autopilot.blacklist) movements.exclusionAreasStep.push((block)=>{ if(!block?.position) return 0; const bp=bot.entity.position; if(Math.hypot(block.position.x-bp.x,block.position.z-bp.z)<=2) return 0; return autopilot.blacklist.some(c=>Date.now()<c.until&&Math.abs(block.position.x-c.x)<=1&&Math.abs(block.position.z-c.z)<=1)?20:0; });
  movements.scaffoldingBlocks=[];
  cachedMovements=movements;
  return movements;
}
function setupMovements(){
  const movements=getMovements();
  movements.allowSprinting=!cfg.idleOnly;
  movements.maxDropDown=cfg.chunkDig?1:3;
  movements.canOpenDoors=!cfg.idleOnly;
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

// 3D voxel standable cells: floor solid, feet+head passable, above-head checked.
// A column can contain several standable levels (under a table/roof and on top of it);
// keep all of them so A* cannot invent a shortcut through the overhead block.
function voxelCandidates(x,z,refY,rangeRefY=refY){
  const out=[];
  const top=Math.floor(Math.max(refY,rangeRefY))+3;
  for(let y=top;y>=Math.floor(Math.min(refY,rangeRefY))-12;y--){
    const below=blockName(new Vec3(x,y-1,z));
    const feet=blockName(new Vec3(x,y,z));
    const head=blockName(new Vec3(x,y+1,z));
    const above=blockName(new Vec3(x,y+2,z));
    if(below==='lava'||feet==='lava'){ if(Math.abs(y-refY)<=1) out.push({x,y,z,cost:100,below,feet,head,above,standable:false}); continue; }
    if(feet==='water'&&(isSolid(below)||below==='water')){ out.push({x,y,z,cost:35,below,feet,head,above,standable:true,water:true}); continue; }
    if(!isSolid(below)) continue;
    if(isSolid(feet)||isSolid(head)) continue;
    let cost=1;
    if(head.endsWith('_leaves')) cost=70;
    else if(feet.endsWith('_leaves')) cost=45;
    else if(feet.endsWith('_log')||head.endsWith('_log')) cost=60;
    if(isSolid(above)) cost=Math.max(cost,25);
    out.push({x,y,z,cost,below,feet,head,above,standable:true,ceiling:isSolid(above)});
  }
  return out;
}
function voxelCell(x,z,refY){
  const candidates=voxelCandidates(x,z,refY);
  if(!candidates.length) return null;
  candidates.sort((a,b)=>Math.abs(a.y-refY)-Math.abs(b.y-refY)||b.y-a.y);
  return candidates[0];
}
function planAStar(target,opts={}){
  const planStartMs=Date.now(); recordOpt('planCall');
  const p=bot.entity.position, base=p.floored();
  const targetDist=Math.hypot(target.x-p.x,target.z-p.z);
  const R=targetDist>12?16:Math.max(6,Math.min(16,Math.ceil(targetDist)+4));
  const gx=Math.max(base.x-R,Math.min(base.x+R,Math.floor(target.x)));
  const gz=Math.max(base.z-R,Math.min(base.z+R,Math.floor(target.z)));
  const cache=autopilot.planColumnsCache;
  let columns;
  const targetY=Number.isFinite(target.y)?Math.floor(target.y):base.y;
  if(cache&&Date.now()-cache.at<2500&&Math.abs(cache.baseX-base.x)<=2&&Math.abs(cache.baseY-base.y)<=2&&Math.abs(cache.baseZ-base.z)<=2&&cache.targetY===targetY&&(cache.R||16)>=R){
    columns=cache.columns; recordOpt('planCacheHit');
  } else {
    columns=new Map();
    const hostiles=Object.values(bot.entities||{}).filter(e=>e&&e.position&&isThreat(e));
    for(let dz=-R;dz<=R;dz++) for(let dx=-R;dx<=R;dx++){
      const x=base.x+dx,z=base.z+dz;
      const nodes=[];
      for(const vc of voxelCandidates(x,z,p.y,targetY)){
        let cost=vc.cost;
        for(const h of hostiles){ const d=Math.hypot(h.position.x-x,h.position.z-z); if(d<6) cost+=30*(1-d/6); }
        if(autopilot.blacklist?.some(c=>Date.now()<c.until&&c.x===x&&c.z===z)&&Math.hypot(x-base.x,z-base.z)>2) cost+=50;
        nodes.push({x,y:vc.y,z,cost,feet:vc.feet,head:vc.head,ceiling:vc.ceiling,standable:vc.standable});
      }
      if(nodes.length) columns.set(x+','+z,nodes);
    }
    autopilot.planColumnsCache={at:Date.now(),baseX:base.x,baseY:base.y,baseZ:base.z,targetY,R,columns};
  }
  const pick=(x,z,refY)=>{
    const nodes=(columns.get(x+','+z)||[]).filter(n=>n.standable&&n.cost<100);
    nodes.sort((a,b)=>Math.abs(a.y-refY)-Math.abs(b.y-refY)||b.y-a.y);
    return nodes[0]||null;
  };
  const start=pick(base.x,base.z,p.y);
  const goal=pick(gx,gz,Number.isFinite(target.y)?target.y:p.y);
  if(!start||!goal){ recordOpt('planFail'); recordOptTime('planMs',Date.now()-planStartMs); return null; }
  const key=c=>c.x+','+c.y+','+c.z;
  const came=new Map(), gScore=new Map([[key(start),0]]);
  const h=c=>Math.hypot(c.x-goal.x,c.z-goal.z)+Math.abs(c.y-goal.y)*0.5;
  const heap=[{node:start,f:h(start)}];
  const heapPush=item=>{ heap.push(item); let i=heap.length-1; while(i>0){ const parent=(i-1)>>1; if(heap[parent].f<=heap[i].f) break; [heap[parent],heap[i]]=[heap[i],heap[parent]]; i=parent; } };
  const heapPop=()=>{ const top=heap[0],last=heap.pop(); if(heap.length){ heap[0]=last; let i=0; for(;;){ let smallest=i; const l=i*2+1,r=l+1; if(l<heap.length&&heap[l].f<heap[smallest].f) smallest=l; if(r<heap.length&&heap[r].f<heap[smallest].f) smallest=r; if(smallest===i) break; [heap[smallest],heap[i]]=[heap[i],heap[smallest]]; i=smallest; } } return top; };
  let guard=0;
  while(heap.length&&guard++<6000){
    const cur=heapPop().node;
    if(cur===goal){
      const path=[]; let c=cur;
      while(c){ path.unshift({x:c.x+0.5,y:c.y,z:c.z+0.5,cost:c.cost}); c=came.get(key(c)); }
      const avoided=path.filter(w=>w.cost>10).length;
      const thinned=path.filter((w,i)=>{
        if(i===0||i===path.length-1) return true;
        const a=path[i-1],b=path[i+1];
        const d1x=Math.sign(w.x-a.x),d1z=Math.sign(w.z-a.z),d2x=Math.sign(b.x-w.x),d2z=Math.sign(b.z-w.z);
        return d1x!==d2x||d1z!==d2z||w.y!==a.y||i%4===0;
      });
      const result={waypoints:thinned,rawLength:path.length,length:thinned.length,avoidedHighCost:avoided,at:Date.now(),target:{x:target.x,y:target.y,z:target.z}};
      if(!opts.quiet){ autopilot.plan=result; apEvent('plan',`A* len ${path.length} highCostCells ${avoided} to ${gx},${gz}`); }
      recordOpt('planOk'); recordOptTime('planMs',Date.now()-planStartMs);
      return result;
    }
    for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]){
      for(const nb of columns.get((cur.x+dx)+','+(cur.z+dz))||[]){
        if(!nb.standable||nb.cost>=100) continue;
        if(nb.y-cur.y>1.01) continue;
        if(cur.y-nb.y>=3) continue;
        if(dx&&dz){
          // Do not cut diagonally through a blocked corner.
          const sideA=(columns.get((cur.x+dx)+','+cur.z)||[]).some(n=>n.standable&&n.cost<100&&Math.abs(n.y-cur.y)<=1.01);
          const sideB=(columns.get(cur.x+','+(cur.z+dz))||[]).some(n=>n.standable&&n.cost<100&&Math.abs(n.y-cur.y)<=1.01);
          if(!sideA||!sideB) continue;
        }
        const ng=gScore.get(key(cur))+Math.hypot(dx,dz)*(1+nb.cost/10)+Math.max(0,nb.y-cur.y)*2+Math.max(0,cur.y-nb.y-1)*5;
        const k=key(nb);
        if(ng<(gScore.get(k)??Infinity)){ gScore.set(k,ng); came.set(k,cur); heapPush({node:nb,f:ng+h(nb)}); }
      }
    }
  }
  if(!opts.quiet) apEvent('plan-failed',`no A* path to ${gx},${gz}`);
  recordOpt('planFail'); recordOptTime('planMs',Date.now()-planStartMs);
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
  // Follow the next planned waypoint; steering to a far waypoint cuts corners into walls/cliffs.
  let steer=target;
  const plan=autopilot.plan;
  if(plan&&plan.waypoints&&plan.waypoints.length>1&&plan.target&&Math.hypot(plan.target.x-target.x,plan.target.z-target.z)<3){
    let nearest=0,nearestDist=Infinity;
    plan.waypoints.forEach((w,i)=>{ const d=Math.hypot(w.x-p.x,w.z-p.z)+Math.abs(w.y-p.y)*0.5; if(d<nearestDist){ nearestDist=d; nearest=i; } });
    const ahead=plan.waypoints.slice(nearest).find(w=>Math.hypot(w.x-p.x,w.z-p.z)>0.8)||plan.waypoints[plan.waypoints.length-1];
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
    if(Date.now()-(autopilot.lastDropEventAt||0)>3000){ autopilot.lastDropEventAt=Date.now(); recordOpt('dropAvoid');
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
    if(Date.now()-(autopilot.lastReplanEventAt||0)>8000){ autopilot.lastReplanEventAt=Date.now(); autopilot.pathKey=null; recordOpt('frontBlockedReplan');
      apEvent('front-blocked-replan','lookahead wall, strafe to clearer side'); }
  }
  bot.setControlState('jump',!!(bot.entity.onGround && needsJumpAhead(dx,dz)));
  if(Date.now()<autopilot.strafeUntil){
    bot.setControlState('left',autopilot.strafeDir>0);
    bot.setControlState('right',autopilot.strafeDir<0);
  } else { bot.setControlState('left',false); bot.setControlState('right',false); }
}
function pathTo(target,range=1,force=false){
  const key=[Math.round(target.x),Math.round(target.y),Math.round(target.z),range].join(',');
  const moving=typeof bot.pathfinder.isMoving==='function' ? bot.pathfinder.isMoving() : false;
  if(!force && key===autopilot.pathKey && moving) return;
  if(!force && key===autopilot.pathKey && Date.now()-autopilot.pathIssuedAt<6000) return;
  try{ planAStar(target); }catch(e){ console.log('plan error',String(e.message||e)); }
  setupMovements();
  autopilot.pathKey=key; autopilot.pathIssuedAt=Date.now(); autopilot.replanCount++; recordOpt('pathReplan');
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
      if(autopilot.manualBusy>0||Date.now()<(autopilot.manualHoldUntil||0)){ apAction('manual','paused for manual command'); return; }
      if(bot.isSleeping){ clearControls(); try{bot.pathfinder.stop();}catch(_){} apAction('idle-sleeping','sleeping in nearby bed'); return; }
      if(autopilot.idleSleepBusy || autopilot.idlePoppyBusy || autopilot.idleEating || autopilot.chatActionBusy) return;
      if(cfg.chunkDig && autopilot.skills.some(sk=>sk.name==="chunk_dig"&&sk.status==="running")){ apAction("chunk-dig","async chunk_dig running; idle tick must not clear controls"); return; }
      if(cfg.idleSleep && autopilot.spawnedAt && Date.now()-autopilot.spawnedAt>5000 && isIdleSleepTime() && Date.now()>=(autopilot.manualWakeUntil||0) && Date.now()-(autopilot.lastIdleSleepAt||0)>=cfg.idleSleepRetryMs){
        apAction('idle-sleep','night; checking nearby bed');
        await processIdleSleep(false);
        return;
      }
      const goal=autopilot.goal||{type:'idle'};
    if(['hunt','goto'].includes(goal.type)&&isInsideHouse()&&!autopilot.houseExitBusy&&Date.now()-(autopilot.houseExitAt||0)>10000){ autopilot.houseExitBusy=true; autopilot.houseExitAt=Date.now(); autopilot.manualBusy++; exitHouseIfInside(null).catch(e=>console.log('house exit fail',String(e.message||e))).finally(()=>{autopilot.houseExitBusy=false; autopilot.manualBusy=Math.max(0,autopilot.manualBusy-1);}); apAction('house-exit','leaving house for outdoor goal'); return; }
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
        // Water climb first: no horizontal goal movement until standing at the top.
        if(goal.y>p.y+0.4){
          const waters=bot.findBlocks({matching:b=>b&&b.name==="water",maxDistance:8,count:300})||[];
          const cols=new Map();
          for(const w of waters){ const k=w.x+","+w.z; if(!cols.has(k)) cols.set(k,[]); cols.get(k).push(w.y); }
          let best=null;
          for(const [k,ys] of cols){ const [x,z]=k.split(",").map(Number); const hd=Math.hypot(p.x-(x+0.5),p.z-(z+0.5)); const top=Math.max(...ys)+1; if(hd<3&&top>p.y+0.4&&ys.some(y=>Math.abs(y-p.y)<=4)&&(!best||hd<best.hd)) best={x,z,hd,top,ys}; }
          if(best){
            try{bot.pathfinder.stop();}catch(_){}
            const inWater=blockName(p.floored())==="water"||blockName(p.floored().offset(0,1,0))==="water";
            bot.setControlState("back",false); bot.setControlState("left",false); bot.setControlState("right",false); bot.setControlState("sprint",false); bot.setControlState("sneak",false);
            if(p.y<best.top-0.85){
              const cx=best.x+0.5,cz=best.z+0.5;
              try{await bot.lookAt(new Vec3(cx,p.y+1.4,cz),true);}catch(_){}
              bot.setControlState("forward",best.hd>0.22);
              bot.setControlState("jump",inWater);
              apAction('idle-water-climb','climb-first y='+p.y.toFixed(2)+' top='+best.top);
              return;
            }
            if(!(bot.entity.onGround&&p.y>=best.top-0.25)){
              const exits=[];
              for(const [dx,dz] of [[-1,0],[0,1],[1,0],[0,-1]]){
                const ex=best.x+dx,ez=best.z+dz;
                const floor=bot.blockAt(new Vec3(ex,best.top-1,ez));
                if(floor&&floor.boundingBox==="block"&&blockName(new Vec3(ex,best.top,ez))==="air"&&blockName(new Vec3(ex,best.top+1,ez))==="air") exits.push({x:ex+0.5,z:ez+0.5,hd:Math.hypot(p.x-(ex+0.5),p.z-(ez+0.5))});
              }
              exits.sort((a,b)=>a.hd-b.hd);
              const exit=exits[0]||{x:best.x+0.5,z:best.z+0.5};
              try{await bot.lookAt(new Vec3(exit.x,best.top+1.2,exit.z),true);}catch(_){}
              bot.setControlState("forward",true);
              bot.setControlState("jump",inWater||bot.entity.onGround);
              apAction('idle-water-exit','exit-first y='+p.y.toFixed(2)+' top='+best.top);
              return;
            }
          }
        }
        // Ladder climb: pathfinder/direct steering to a point directly above spins and slips.
        // Center on the ladder cell and keep moving into its support wall.
        if(goal.y>p.y+1){
          const base=p.floored();
          let ladder=null;
          for(const off of [[0,0,0],[0,1,0],[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,1,0],[-1,1,0],[0,1,1],[0,1,-1]]){
            const b=bot.blockAt(base.offset(off[0],off[1],off[2]));
            if(b&&b.name==='ladder'){ ladder=b; break; }
          }
          if(ladder){
            const center=ladder.position.offset(0.5,0,0.5);
            const hd=Math.hypot(p.x-center.x,p.z-center.z);
            if(hd<1.35){
              try{bot.pathfinder.stop();}catch(_){}
              let facing=null; try{facing=ladder.getProperties()?.facing;}catch(_){}
              const outward={north:[0,-1],south:[0,1],west:[-1,0],east:[1,0]}[facing]||[0,0];
              const intoX=-outward[0], intoZ=-outward[1];
              const now=Date.now();
              if(!autopilot.ladderClimb){
                autopilot.ladderClimb={at:now,y:p.y,jump:true};
              } else if(p.y>autopilot.ladderClimb.y+0.5){
                autopilot.ladderClimb.at=now; autopilot.ladderClimb.y=p.y;
              } else if(now-autopilot.ladderClimb.at>1200){
                // No rise (or slipping): jump into/while on the ladder.
                autopilot.ladderClimb.jump=true; autopilot.ladderClimb.at=now; autopilot.ladderClimb.y=p.y;
              }
              if(bot.entity.onGround) autopilot.ladderClimb.jump=true;
              const look=new Vec3(center.x+intoX*0.45,p.y+1.65,center.z+intoZ*0.45);
              try{await bot.lookAt(look,true);}catch(_){}
              bot.setControlState('back',false);
              bot.setControlState('left',false);
              bot.setControlState('right',false);
              bot.setControlState('sprint',false);
              bot.setControlState('sneak',false);
              bot.setControlState('jump',!!autopilot.ladderClimb.jump);
              bot.setControlState('forward',true);
              apAction('idle-ladder-climb',`ladder ${ladder.position.x},${ladder.position.y},${ladder.position.z} facing=${facing} centerDist=${hd.toFixed(2)} jump=${!!autopilot.ladderClimb.jump} y=${p.y.toFixed(2)} goalY=${goal.y}`);
              return;
            }
          }
        }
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
    if(isInsideHouse()&&!autopilot.houseExitBusy&&p.z<housePlan().maxZ-0.5&&Date.now()-(autopilot.lastDoorCloseAt||0)>3000){
      autopilot.lastDoorCloseAt=Date.now();
      const planD=housePlan(); const db=bot.blockAt(new Vec3(planD.door.x,planD.door.y,planD.door.z));
      let open=false; try{ open=db&&db.getProperties()?.open===true; }catch(_){}
      if(db&&db.name.endsWith('_door')&&open&&p.distanceTo(db.position.offset(0.5,0.5,0.5))<=4){
        try{ await bot.lookAt(db.position.offset(0.5,0.5,0.5),true); await bot.activateBlock(db); apEvent('door-close','inside house'); }catch(_){}
      }
    }
    // Safety: hostile close (except explicit fight goal)
    const hostile=nearestThreat();
    const hostileDist=hostile?hostile.position.distanceTo(p):999;
    const atHome1=autopilot.home&&p.distanceTo(new Vec3(autopilot.home.x,autopilot.home.y,autopilot.home.z))<4;
    if(hostile && hostileDist<=8 && goal.type!=='fight' && !isInsideHouse() && !(atHome1&&hostileDist>6) && !(nearDoorEntry()&&(hostileDist>3.5||goal.type==='home'))){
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
      const bedDistNow=autopilot.bed?Math.hypot(p.x-autopilot.bed.x,p.z-autopilot.bed.z):999;
      const plan=housePlan(); const inside=isInsideHouse();
      const bedReachable=autopilot.bed&&bedDistNow<=4.5&&Math.abs(p.y-autopilot.bed.y)<=1.5&&(inside||homeDist<=3.5);
      if((homeDist>3||bedDistNow>1.8||(autopilot.bed&&p.y<autopilot.bed.y-1.5))&&!shelterHere&&!bedReachable){
        // Never path to the bed cell itself (occupied -> A* fails, bot climbs walls).
        // Route: door-front (south) -> door -> interior centre, then sleep.
        let dest={x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ+2.5};
        if(inside) dest={x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ-1.5};
        else if(p.z>plan.maxZ+0.5&&Math.abs(p.x-(plan.door.x+0.35))<1.2) dest=p.z>plan.maxZ+1.2?{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ+0.5}:{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ-1.5};
        else if(p.y<plan.door.y-1&&homeDist<=24) dest={x:plan.door.x+0.35,y:plan.door.y-3,z:plan.maxZ+5.5};
        else if(homeDist>16) dest=autopilot.home;
        const doorB=bot.blockAt(new Vec3(plan.door.x,plan.door.y,plan.door.z));
        let doorOpen=false; try{ doorOpen=doorB&&doorB.getProperties()?.open===true; }catch(_){}
        if(!inside&&doorB&&doorB.name.endsWith('_door')&&!doorOpen&&bot.entity.position.distanceTo(doorB.position.offset(0.5,0.5,0.5))<=3&&Date.now()-(autopilot.lastDoorOpenAt||0)>3000){
          autopilot.lastDoorOpenAt=Date.now();
          try{ await bot.lookAt(doorB.position.offset(0.5,0.5,0.5),true); await bot.activateBlock(doorB); apEvent('door-open','night return'); }catch(_){}
        }
        if(inside) directMoveToward(dest,false);
        else if(dest.z<plan.maxZ&&bot.entity.position.distanceTo(new Vec3(plan.door.x+0.35,plan.door.y,plan.maxZ+0.5))<=3.5) directMoveToward(dest,false);
        else pathTo(dest,0.7);
        if(!noScaffold()&&autopilot.bed&&p.y<autopilot.bed.y-1.5&&bedDistNow<=6&&Date.now()-(autopilot.lastScaffoldAt||0)>10000) scaffoldSelfEscape('below-bed').catch(()=>{});
        else if(Date.now()-autopilot.lastMoveAt>1800) directMoveToward(dest,true);
        apAction('return-home',`night return to bed dist ${bedDistNow.toFixed(1)} y ${p.y.toFixed(1)}`); return;
      }
      if(inside&&Date.now()-(autopilot.lastDoorCloseAt||0)>5000){
        autopilot.lastDoorCloseAt=Date.now();
        const db=bot.blockAt(new Vec3(plan.door.x,plan.door.y,plan.door.z));
        let open=false; try{ open=db&&db.getProperties()?.open===true; }catch(_){}
        if(db&&db.name.endsWith('_door')&&open&&bot.entity.position.distanceTo(db.position.offset(0.5,0.5,0.5))<=4){
          try{ await bot.lookAt(db.position.offset(0.5,0.5,0.5),true); await bot.activateBlock(db); apEvent('door-close','night inside house'); }catch(_){}
        } else if(db&&!db.name.endsWith('_door')&&!isHouseSolid(db.name)){
          const sealMat=['dirt','cobblestone','oak_planks','birch_planks','spruce_planks'].find(m=>itemCount(m)>=2);
          if(sealMat){ let sealed=0; for(const yy of [plan.door.y,plan.door.y+1]){ try{ const r=await placeItemAt(sealMat,plan.door.x,yy,plan.door.z,'doorway-seal'); if(r.ok) sealed++; }catch(_){} } if(sealed) apEvent('doorway-seal',sealMat+' x'+sealed+' (door missing)'); }
        }
      }
      if(autopilot.sleepWaitTarget&&inside&&Date.now()-autopilot.lastSleepAt<=8000){
        const wt=autopilot.sleepWaitTarget;
        if(Math.hypot(p.x-wt.x,p.z-wt.z)>0.45){ directMoveToward(wt,false); apAction("home","sleep blocked: move to farthest interior cell"); return; }
        clearControls(); apAction("home","sleep blocked: wait farthest interior cell"); return;
      }
      if(autopilot.bed && Date.now()-autopilot.lastSleepAt>8000){
        autopilot.lastSleepAt=Date.now();
        const bedBlock=bot.blockAt(new Vec3(autopilot.bed.x,autopilot.bed.y,autopilot.bed.z));
        if(bedBlock && bedBlock.name.endsWith('_bed')){
          try{ clearControls(); autopilot.sleepWaitTarget=null; await bot.sleep(bedBlock); apAction('sleeping','sleep in bed'); return; }
          catch(e){ apAction('home',`sleep failed ${String(e.message||e)}`); const plan2=housePlan();
          if(isInsideHouse()){
            autopilot.lastSleepAt=Date.now()+12000;
            const cells=[];
            for(let cx=plan2.minX+1;cx<plan2.maxX;cx++) for(let cz=plan2.minZ+1;cz<plan2.maxZ;cz++){
              const feet=blockName(new Vec3(cx,plan2.door.y,cz));
              if(!['air','cave_air'].includes(feet)) continue;
              const hd2=hostile?Math.hypot(cx+0.5-hostile.position.x,cz+0.5-hostile.position.z):99;
              cells.push({x:cx+0.5,y:plan2.door.y,z:cz+0.5,hd:hd2});
            }
            cells.sort((a,b)=>b.hd-a.hd);
            autopilot.sleepWaitTarget=cells.length?cells[0]:null;
            if(cells.length&&Math.hypot(p.x-cells[0].x,p.z-cells[0].z)>0.6) directMoveToward(cells[0],false); else clearControls();
          } else pathTo({x:plan2.door.x+0.35,y:plan2.door.y,z:plan2.maxZ+2.5},0.7); }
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
          try{ await placeItemAt(mat,bx+ox,by+oy,bz+oz,'shelter-seal'); placed++; }catch(_){}
        }
        if(placed) apEvent('shelter-seal',`placed ${placed} blocks at ${bx},${by},${bz}`);
      }
      clearControls(); apAction('home','at home at night'); return;
    }
    // Stuck / loop detection for movement goals
    const movementGoal=['goto','home','hunt','follow'].includes(goal.type);
    if(movementGoal && !isInsideHouse() && Date.now()-autopilot.lastMoveAt>2200){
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
    if(isInsideHouse()&&autopilot.exploreTarget&&['home','goto','hunt'].includes(goal.type)){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.pathKey=''; }
    if(autopilot.exploreTarget && Date.now()<autopilot.exploreUntil && ['hunt','follow','home','goto'].includes(goal.type)){
      const detourDist=Math.hypot(p.x-autopilot.exploreTarget.x,p.z-autopilot.exploreTarget.z);
      if(detourDist<=2){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.pathKey=''; }
      else { pathTo(autopilot.exploreTarget,2); if(detourDist<2.5||Date.now()-autopilot.lastMoveAt>4000) directMoveToward(autopilot.exploreTarget,false); apAction('detour',`${goal.type} detour dist ${detourDist.toFixed(1)}`); return; }
    }
    if(['hunt','goto'].includes(goal.type)&&isInsideHouse()){
      if(!autopilot.houseExitBusy&&Date.now()-(autopilot.houseExitAt||0)>10000){
        autopilot.houseExitBusy=true; autopilot.houseExitAt=Date.now(); autopilot.manualBusy++;
        exitHouseIfInside(null).catch(e=>console.log('house exit fail',String(e.message||e))).finally(()=>{autopilot.houseExitBusy=false; autopilot.manualBusy=Math.max(0,autopilot.manualBusy-1);});
      }
      clearControls(); try{bot.pathfinder.stop();}catch(_){}
      apAction('house-exit-wait','inside house: exit or wait, never path through walls'); return;
    }
    const doorBlock=bot.findBlock({matching:b=>b.name.endsWith('_door'),maxDistance:goal.type==='home'?5:2});
    if(doorBlock&&!isInsideHouse()&&p.z>housePlan().maxZ-1){ const st=doorBlock.getProperties(); if(st&&st.open===false&&st.half==='lower'){ try{ await bot.activateBlock(doorBlock); apEvent('door-open',`${doorBlock.position}`); }catch(_){} } }
    switch(goal.type){
      case 'idle': clearControls(); try{bot.pathfinder.stop();}catch(_){} apAction('idle','idle'); return;
      case 'skill': apAction('skill',`async skill ${goal.skill||''} running`); return;
      case 'eat': apAction('eat','eat skill running'); return;
      case 'goto': case 'home': {
        let dest=goal.type==='home'?(autopilot.home||goal):goal;
        if(goal.type==='home'&&autopilot.home){
          const plan=housePlan();
          if(isInsideHouse()) dest={x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ-1.5};
          else if(p.z>plan.maxZ+0.5&&Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)<=11){
            const staging={x:plan.door.x+0.35,y:plan.door.y-3,z:plan.maxZ+5.5};
            if(p.y<plan.door.y-1&&Math.hypot(p.x-staging.x,p.z-staging.z)>1.2) dest=staging;
            else if(p.y<plan.door.y-1) dest={x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ+1.5};
            else dest=Math.abs(p.x-(plan.door.x+0.35))>0.45?{x:plan.door.x+0.35,y:p.y,z:(p.z>plan.maxZ+2.2?plan.maxZ+5.5:p.z)}:(p.z>plan.maxZ+2.2?{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ+1.5}:(p.z>plan.maxZ+1.2?{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ+0.5}:{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ-1.5}));
          }
          else if(p.y<plan.door.y-1&&Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)<=24) dest={x:plan.door.x+0.35,y:plan.door.y-3,z:plan.maxZ+5.5};
          else if(Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)<=20) dest={x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ+2.5};
        }
        if(dest.x===undefined){ apAction('idle','no destination'); return; }
        const dist=Math.hypot(p.x-dest.x,p.z-dest.z);
        if((goal.type!=='home'||isInsideHouse()) && dist<=(goal.type==='home'?3:(goal.range??1.5)) && Math.abs(p.y-dest.y)<4){
          clearControls(); try{bot.pathfinder.stop();}catch(_){}
          apAction('arrived',`arrived ${dest.x},${dest.y},${dest.z}`); apEvent('arrived',`${dest.x},${dest.y},${dest.z}`); completeCurrentTask('arrived'); return;
        }
        const plan2=housePlan();
        const nearDoorSouth=goal.type==='home'&&autopilot.home&&p.z>plan2.maxZ+0.5&&Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)<=11;
        const alignedEntry=nearDoorSouth&&Math.abs(p.x-(plan2.door.x+0.35))<=0.45&&(p.y>=plan2.door.y-3||p.z>plan2.maxZ+4.5);
        if(alignedEntry){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; directMoveToward(dest,true); }
        else { pathTo(dest,goal.type==='home'?2:(goal.range??1)); if(dist<2.5||Date.now()-autopilot.lastMoveAt>4000) directMoveToward(dest,dist>4); }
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
        const recoveryHunt=!!goal.recovery&&(bot.health<=10||bot.food<=8)&&!huntTi.night&&huntHostileDist>16&&huntHomeDist<=24;
        const huntLimit=Math.min(recoveryHunt?20:((bot.health<=10||bot.food<=12)?20:((bot.health>14&&bot.food>14)?40:32)),goal.searchRadius||24,goal.maxDistance||(goal.nearHomeOnly===false?40:16));
        const huntHasWeapon=!!(itemCount('wooden_sword')||itemCount('stone_sword')||itemCount('iron_sword')||itemCount('wooden_axe')||itemCount('stone_axe')||itemCount('iron_axe')); if(autopilot.home&&(huntTi.night||huntTi.shouldHeadHome||(!recoveryHunt&&(bot.health<=6||bot.food<=4))||huntHomeDist>huntLimit||(huntHostileDist<=12&&(!huntHasWeapon||bot.health<20))||(huntHostile?.name==='skeleton'&&huntHostileDist<=16&&!huntHasWeapon))){
          emergencyController('hunt-safety');
          if(!autopilot.emergency) forceReturnHome(huntTi.night?'night-return':(huntTi.shouldHeadHome?'head-home-before-night':'hunt-safety-return'));
          pathTo(autopilot.home,1); if(Date.now()-autopilot.lastMoveAt>1800) directMoveToward(autopilot.home,true);
          apAction('return-home',`hunt stopped for safety homeDist ${huntHomeDist.toFixed(1)} hp ${bot.health} food ${bot.food}`); return;
        }
        if(!autopilot.huntExploreStartedAt) autopilot.huntExploreStartedAt=Date.now();
        const names=new Set(goal.names||['sheep','pig','cow','chicken']);
        if(!autopilot.equippedForHunt){ autopilot.equippedForHunt=true; equipBest().catch(()=>{}); }
        autopilot.huntIgnore=autopilot.huntIgnore||{};
        const preyRadius=Math.min(huntLimit,goal.searchRadius||huntLimit); const prey=nearestEntity(e=>names.has(e.name)&&e.position.distanceTo(p)<=48&&(!autopilot.home||(Math.hypot(e.position.x-autopilot.home.x,e.position.z-autopilot.home.z)<=preyRadius&&e.position.x<=autopilot.home.x+4&&e.position.z>=autopilot.home.z-6&&e.position.y>=autopilot.home.y-3))&&!(autopilot.huntIgnore[e.id]>Date.now()));
        const visiblePrey=prey||nearestEntity(e=>names.has(e.name)&&e.position.distanceTo(p)<=48&&!(autopilot.huntIgnore[e.id]>Date.now()));
        if(visiblePrey){
          autopilot.lastPreyPos=visiblePrey.position.clone();
          autopilot.memory.sheepSpots=[...(autopilot.memory.sheepSpots||[]).filter(x=>Math.hypot(x.x-visiblePrey.position.x,x.z-visiblePrey.position.z)>8),{name:visiblePrey.name,x:Math.round(visiblePrey.position.x),y:Math.round(visiblePrey.position.y),z:Math.round(visiblePrey.position.z),t:Date.now()}].slice(-12);
        }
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
            directMoveToward({x:tx,y:prey.position.y,z:tz},dist>4&&bot.food>12&&bot.health>10);
          }
          apAction('hunt',`chase ${prey.name} dist ${dist.toFixed(1)} stuck ${autopilot.huntStuck||0}`); return;
        }
        const drop=nearestEntity(e=>e.name==='item'&&e.position.distanceTo(p)<14&&Math.abs(e.position.y-p.y)<=2.5&&!(autopilot.dropIgnoreUntil>Date.now()));
        if(drop){
          if(!autopilot.dropSince||autopilot.dropId!==drop.id){autopilot.dropId=drop.id;autopilot.dropSince=Date.now();autopilot.dropStartDist=drop.position.distanceTo(p);}
          if(Date.now()-autopilot.dropSince>3000){ autopilot.dropIgnoreUntil=Date.now()+60000; autopilot.dropSince=null; apEvent('drop-ignore','unreachable drop ignored 60s'); }
          else { autopilot.huntExploreStartedAt=Date.now(); directMoveToward(drop.position,bot.food>8); apAction('hunt','pickup drop direct'); return; }
        }
        const noPreyLimitMs=(bot.health<=10||bot.food<=8)?30000:45000;
        if(Date.now()-(autopilot.huntExploreStartedAt||Date.now())>noPreyLimitMs){
          const curTask=autopilot.tasks.find(t=>t.id===autopilot.currentTaskId);
          apEvent('hunt-explore-timeout',`no prey ${Math.round(noPreyLimitMs/1000)}s homeDist ${huntHomeDist.toFixed(1)}`);
          if(curTask) cancelExecutionTask(curTask,'timeout:no-prey-explore',{select:false});
          autopilot.huntExploreStartedAt=null;
          forceReturnHome('timeout-return');
          pathTo(autopilot.home,1); apAction('return-home','hunt explore timeout; return home'); return;
        }
        // lost prey: search around last/visible prey position, never stand still
        const remembered=(autopilot.memory.sheepSpots||[]).slice().sort((a,b)=>b.t-a.t).find(q=>autopilot.home&&Math.hypot(q.x-autopilot.home.x,q.z-autopilot.home.z)<=40); const center=autopilot.lastPreyPos||(remembered?{x:remembered.x,y:remembered.y,z:remembered.z}:null)||autopilot.home||p;
        if(visiblePrey&&!prey&&autopilot.home&&Math.hypot(visiblePrey.position.x-autopilot.home.x,visiblePrey.position.z-autopilot.home.z)<=huntLimit+8){
          const target=clampHomeTarget({x:visiblePrey.position.x,y:visiblePrey.position.y,z:visiblePrey.position.z},huntLimit);
          autopilot.exploreTarget=target; autopilot.exploreUntil=Date.now()+25000;
          directMoveToward(target,false);
          apAction('hunt-explore',`visible prey outside radius: head toward ${visiblePrey.name} ${Math.round(visiblePrey.position.x)},${Math.round(visiblePrey.position.z)} limit ${huntLimit}`);
          return;
        }
        if(!autopilot.exploreTarget||Date.now()>autopilot.exploreUntil||Math.hypot(p.x-autopilot.exploreTarget.x,p.z-autopilot.exploreTarget.z)<3){
          // choose open ground (plains) over dense forest: score 8 directions
          let best=null;
          const avoidSectors=(autopilot.memory.avoidSectors||[]).filter(x=>x.until>Date.now());
          for(let k=0;k<8;k++){
            const ang=autopilot.exploreAngle+0.8+k*0.785;
            if(autopilot.home&&avoidSectors.some(x=>Math.abs(((ang-x.angle+Math.PI*3)%(Math.PI*2))-Math.PI)<0.7)) continue;
            const ex=center.x+Math.cos(ang)*16, ez=center.z+Math.sin(ang)*16;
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
            let score=grass*3-leaves*2-logs*4-(vc.cost||0); if(autopilot.home){ if(ex>autopilot.home.x+3) score-=25; if(ex<autopilot.home.x-3) score+=12; if(ez>autopilot.home.z+4) score+=6; if(vc.y!==undefined&&vc.y<autopilot.home.y-4) score-=20; }
            if(!best||score>best.score) best={ang,ex,ez,score};
          }
          if(best){ autopilot.exploreAngle=best.ang; }
          let ex=best?best.ex:center.x+Math.cos(autopilot.exploreAngle+=0.8)*16;
          let ez=best?best.ez:center.z+Math.sin(autopilot.exploreAngle)*16;
          if(autopilot.home){
            let maxR=Math.min(huntLimit,goal.searchRadius||huntLimit); if(timeInfo().secToNight<240) maxR=Math.min(maxR,32);
            const dxh=ex-autopilot.home.x, dzh=ez-autopilot.home.z, dh=Math.hypot(dxh,dzh);
            if(dh>maxR){ ex=autopilot.home.x+dxh/dh*maxR; ez=autopilot.home.z+dzh/dh*maxR; }
          }
          apEvent("explore-open",best?`score ${best.score} target ${Math.round(ex)},${Math.round(ez)}`:"no open target");
          autopilot.exploreTarget={x:ex,y:p.y,z:ez};
          autopilot.exploreUntil=Date.now()+25000; autopilot.pathKey='';
        }
        autopilot.exploreTarget=clampHomeTarget(autopilot.exploreTarget,huntLimit); if(autopilot.home){autopilot.exploreTarget.x=Math.min(autopilot.exploreTarget.x,autopilot.home.x+4); autopilot.exploreTarget.z=Math.max(autopilot.exploreTarget.z,autopilot.home.z-6);}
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
  if(Date.now()-(autopilot.lastSaveAt||0)<2000) return; autopilot.lastSaveAt=Date.now();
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
  const action=opts.action||(timeInfo().night&&(isInsideHouse()||homeDist<=4.5)&&autopilot.bed?'sleep':'return-home');
  cancelNonSafeExecutions(reason,{scheduleRetry:true});
  if((isInsideHouse()||homeDist<=4.5)&&action!=='sleep'){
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
function nearDoorEntry(p=bot.entity.position){
  if(!autopilot.home||!p) return false;
  const plan=housePlan();
  return isInsideHouse()||(p.z>=plan.maxZ-1&&p.z<=plan.maxZ+7&&Math.abs(p.x-(plan.door.x+0.35))<=7&&p.y>=plan.door.y-6&&p.y<=plan.door.y+2);
}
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
      const homeWeight=(hl<=16)?55:((bot.health<=10&&hl<=20)?45:((bot.food<=6||bot.health<=10||p.y<autopilot.home.y-4)?18:7));
      score+=((dx*hx+dz*hz)/hl)*homeWeight;
      if(hl<=20) score-=Math.max(0,Math.hypot(p.x+dx*6-autopilot.home.x,p.z+dz*6-autopilot.home.z)-hl)*10;
    }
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
    if(!floor) score-=40; if(autopilot.home&&floor){ let fy=null; for(let y=Math.floor(p.y)+2;y>=Math.floor(p.y)-10;y--){ if(isSolid(blockName(new Vec3(ax,y,az)))){fy=y;break;} } if(fy!==null&&fy<autopilot.home.y-5) score-=90; if(ax>autopilot.home.x+3&&fy!==null&&fy<autopilot.home.y-2) score-=70; const plan=housePlan(); const stageX=plan.door.x+0.35,stageZ=plan.maxZ+5.5; if(Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)<=20) score+=((dx*(stageX-p.x)+dz*(stageZ-p.z))/(Math.hypot(stageX-p.x,stageZ-p.z)||1))*35; }
    if(!best||score>best.score) best={ang,score,off};
  }
  if(!best) best={ang:baseAng+Math.PI/2,score:-999,off:1.57};
  fleeState.angle=best.ang;
  return {dest:new Vec3(p.x+Math.cos(best.ang)*10,p.y,p.z+Math.sin(best.ang)*10),off:best.off,score:best.score};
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
  const planNow=autopilot.home?housePlan():null;
  const hostileInside=!!(planNow&&hostile&&hostile.position.x>=planNow.minX&&hostile.position.x<=planNow.maxX+1&&hostile.position.z>=planNow.minZ&&hostile.position.z<=planNow.maxZ+1&&hostile.position.y>=planNow.wallMinY-0.5&&hostile.position.y<=planNow.roofY+0.5);
  const safeInsideHouse=!!(planNow&&isInsideHouse()&&!hostileInside);
  if(hostile&&hostileInside&&isInsideHouse()&&hd<=3.4){
    autopilot.reflexUntil=Date.now()+400;
    bot.lookAt(hostile.position.offset(0,(hostile.height||1.8)*0.7,0),true).catch(()=>{});
    bot.setControlState('forward',hd>1.8); bot.setControlState('jump',bot.entity.onGround);
    if(Date.now()-(autopilot.lastAttackAt||0)>=620){ bot.attack(hostile); autopilot.lastAttackAt=Date.now(); apEvent('house-hostile-attack',hostile.name+' dist '+hd.toFixed(1)); }
    apAction('fight-house-hostile',hostile.name+' inside house dist '+hd.toFixed(1)); return;
  }
  if(hostile&&hd<=12&&autopilot.goal.type!=='fight'&&!isInsideHouse()&&!(atHome2&&hd>6)&&!safeInsideHouse&&!(nearDoorEntry()&&(hd>3.5||autopilot.goal.type==='home'))){
    autopilot.reflexUntil=Date.now()+400; if(bot.health<=10||bot.food<=8||autopilot.goal.type==='hunt') emergencyController('reflex-hostile-low-hp'); else pauseCurrentTask('flee-hostile');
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
  if(autopilot.status==='flee-hostile'&&hd>14&&bot.health>10&&bot.food>8) resumePausedTask();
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
    autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.escalation=0; autopilot.pathKey='';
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
  let dest=autopilot.goal.x!==undefined?autopilot.goal:(autopilot.goal.type==='home'?autopilot.home:null);
  if(dest&&autopilot.goal.type==='home'&&autopilot.home){
    const plan=housePlan();
    dest=isInsideHouse()?{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ-1.5}:(p.z>plan.maxZ+0.5&&Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)<=11?(p.z>plan.maxZ+1.8?{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ+1.5}:{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ-1.5}):{x:plan.door.x+0.35,y:plan.door.y,z:plan.maxZ+2.5});
    if(isInsideHouse()){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; }
  }
  if(dest&&['goto','home'].includes(autopilot.goal.type)&&!(autopilot.goal.type==='home'&&isInsideHouse()&&Math.hypot(p.x-dest.x,p.z-dest.z)<=3.5)){
    const dist=Math.hypot(p.x-dest.x,p.z-dest.z);
    if(autopilot.lastGoalDist===null||dist<autopilot.lastGoalDist-0.5){ autopilot.lastGoalDist=dist; autopilot.lastProgressAt=Date.now(); autopilot.escalation=0; }
    else if(Date.now()-autopilot.lastProgressAt>2000){
      autopilot.lastProgressAt=Date.now(); autopilot.escalation=Math.min(5,autopilot.escalation+1);
      apEvent('stuck-escalation',`level ${autopilot.escalation} dist ${dist.toFixed(1)}`);
      if(autopilot.escalation===1){ autopilot.strafeDir*=-1; autopilot.strafeUntil=Date.now()+1200; }
      if(autopilot.escalation===2){ bot.setControlState('jump',!!bot.entity.onGround); directMoveToward(dest,true); }
      if(autopilot.escalation===3){ clearHeadObstacles('planning-stuck').catch(()=>{}); }
      if(autopilot.escalation===4){
        const plan4=housePlan(); const nearDoorSouth4=p.z>plan4.maxZ+0.5&&autopilot.home&&Math.hypot(p.x-autopilot.home.x,p.z-autopilot.home.z)<=9;
        const chosen=(isInsideHouse()||nearDoorSouth4)?null:chooseReturnDetour(dest);
        if(chosen&&chosen.planLen<999){
          autopilot.exploreTarget=chosen.dest;
          autopilot.exploreUntil=Date.now()+20000; autopilot.lastReturnDetourAt=Date.now(); directMoveToward(autopilot.exploreTarget,false); autopilot.pathKey='';
          apEvent('return-detour',`escalation4 detour ${Math.round(autopilot.exploreTarget.x)},${Math.round(autopilot.exploreTarget.z)} planLen=${chosen.planLen}`);
        } else {
          autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.pathKey='';
          apEvent('return-detour-skipped',isInsideHouse()?'inside house':(nearDoorSouth4?'near door south: direct entry':'no reachable detour'));
        }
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
  if(autopilot.memory?.bed) autopilot.bed=autopilot.memory.bed;
  const inv=invMap(), ti=timeInfo(), dg=dangerInfo();
  const planks=Object.entries(inv).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
  const logs=Object.entries(inv).filter(([k])=>k.endsWith('_log')).reduce((a,[,v])=>a+v,0);
  const wool=woolCount(inv), hasBedItem=Object.keys(inv).some(k=>k.endsWith('_bed'));
  const food=['cooked_mutton','cooked_porkchop','cooked_beef','cooked_chicken','bread','mutton','porkchop','beef','chicken','baked_potato','golden_carrot','carrot','apple'].reduce((a,k)=>a+(inv[k]||0),0);
  const chestInv={}; for(const i of (autopilot.memory.chestContents||[])) chestInv[i.name]=(chestInv[i.name]||0)+i.count;
  const chestPlanks=Object.entries(chestInv).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
  const chestLogs=Object.entries(chestInv).filter(([k])=>k.endsWith('_log')).reduce((a,[,v])=>a+v,0);
  const woodEquiv=planks+logs*4+chestPlanks+chestLogs*4;
  const hasPickaxe=!!(inv.wooden_pickaxe||inv.stone_pickaxe||inv.iron_pickaxe||chestInv.wooden_pickaxe||chestInv.stone_pickaxe||chestInv.iron_pickaxe);
  const tasks=[];
  const add=(skill,reason,verify,params={})=>{
    const retry=retryInfo(skill);
    const adjusted=adjustedRetryParams(skill,params);
    tasks.push({skill,reason,verify,params:adjusted,retry:retry?{active:retry.active,retryAt:retry.retryAt,remainingMs:retry.remainingMs,class:retry.class,failures:retry.failures,fallbackAction:retry.fallbackAction}:null});
  };
  const homeDist=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):0;
  const hostileDist=nearestHostileDistance();
  const returnDeadline=ti.shouldHeadHome||(!ti.night&&ti.homeEtaSec!==null&&ti.secToNight<=ti.homeEtaSec+60);
  const atHome=isInsideHouse()||homeDist<=4.5;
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
    else if(bot.health>6&&bot.food>2&&ti.secToNight>150&&(!inv.wooden_pickaxe&&!inv.stone_pickaxe&&!inv.iron_pickaxe||!chestBlockExists())&&planks+logs*4<17) add('gather_wood','recovery: reachable trunk wood first for tools/chest before food hunt','logs/planks enough for tools+chest',{count:6,maxDistance:24,nearHomeOnly:true,recovery:true});
    else if(criticalFoodRecoveryAllowed({night:ti.night,hp:bot.health,food:bot.food,foodItems:food,hostileDist,secToNight:ti.secToNight,homeDist})) add('hunt_food','critical hunger, no food: safe daytime near-home recovery hunt before house/tools; no sprint','food items >=1',{count:1,searchRadius:24,nearHomeOnly:true,recovery:true,criticalRecovery:true});
    else if(bot.health>10&&bot.food>2&&hostileDist>16&&ti.timeOfDay>1000) add('hunt_food','recovery at home: near-home food hunt only, no sprint, radius 24','food items >=1',{count:1,searchRadius:24,nearHomeOnly:true,recovery:true});
    else add('go_home',bot.health<=4&&bot.food<=2&&food===0?'intentional-respawn candidate only after valuables are secured and safe food recovery is impossible':'critical hp/food and no food: unsafe to hunt now, shelter at home','at home, no unsafe hunt');
  }
  const sheepRetry=retryInfo('hunt_sheep');
  const searchRadius=sheepRetry?.nextParams?.searchRadius||32;
  if(!autopilot.bed&&!hasBedItem){
    if(wool<3) add('hunt_sheep',`bed first: wool ${wool}/3, near-home search radius ${searchRadius}`,'wool >=3 in inventory or chest',{count:3,searchRadius,nearHomeOnly:true});
    if(planks+logs*4<7) add('gather_wood',`bed needs 3 planks + table: planks ${planks} logs ${logs}`,'planks+logs*4 >=7',{count:6,maxDistance:24,nearHomeOnly:true,recovery:true});
    if(wool>=3&&planks>=3) add('make_bed','wool and planks ready','bed block placed and memory.bed set');
    const bp=bedPlan(); if(!bp.feasible) add('go_home',`bed not feasible before night (est ${bp.estSec}s vs ${bp.secToNight}s): shelter first`,'shelter set before night');
  }
  const canWorkAway=!ti.night&&!returnDeadline&&homeDist<=((bot.health<=10||bot.food<=8)?28:40)&&ti.secToNight>(ti.homeEtaSec||0)+((bot.health<=10||bot.food<=8)?240:180);
  if(canWorkAway&&bot.health>10&&hostileDist>16&&bot.food!==undefined&&bot.food<=12&&bot.food>4&&food===0) add('hunt_food','hunger low and no food, near home in daytime','food items >=2',{count:2,searchRadius:(bot.health<=10||bot.food<=8)?24:32,nearHomeOnly:true,recovery:bot.health<=10||bot.food<=8});
  if(autopilot.bed&&(!hasPickaxe||!chestBlockExists())&&woodEquiv<17&&homeDist<=32&&ti.secToNight>120&&bot.health>6&&bot.food>2&&hostileDist>12) add('gather_wood','tools/chest need wood first: reachable trunk logs','wood incl chest >=17',{count:6,maxDistance:24,nearHomeOnly:true,recovery:true});
  if(autopilot.bed&&(!inv.stone_pickaxe&&!inv.iron_pickaxe||!chestBlockExists())&&(woodEquiv>=9||hasPickaxe)&&homeDist<=24&&ti.secToNight>180&&bot.health>6&&bot.food>=2) add('craft_tools','bed done: retrieve chest materials, gather exposed stone, craft stone tools/furnace','stone tools and furnace ready',{nearHomeOnly:true,recovery:true});
  if(autopilot.bed&&food>=6&&homeDist<=8&&chestBlockExists()) add('deposit_chest','store surplus food/materials, keep a small working set','surplus deposited',{surplus:true});
  if(canWorkAway&&autopilot.bed&&(inv.stone_pickaxe||woodEquiv>=9)&&food<4&&bot.health>10&&bot.food>8&&hostileDist>16) add('hunt_food','stock food in daytime; prey scarce near cliff, search radius 32','food items >=2',{count:2,searchRadius:32,nearHomeOnly:true,recovery:false});
  if(food>=4&&homeDist>8) add('go_home','food secured: return home and deposit surplus','at home with food');
  const house=houseStatus();
  if(autopilot.bed&&autopilot.home&&!house.complete&&homeDist<=24&&ti.secToNight>240&&bot.health>6&&bot.food>2) add('build_house',`closed house incomplete: missing ${house.missing.length}/${house.total} blocks; gather materials then walls/roof/floor/door`,'house walls roof floor door verified',{nearHomeOnly:true});
  const stairs=house.complete?stairsStatus():{complete:true,missing:[]};
  if(autopilot.bed&&house.complete&&!stairs.complete&&homeDist<=24&&ti.secToNight>180&&bot.health>6&&bot.food>2) add('build_stairs','door south stairs missing '+stairs.missing.length+'/'+stairs.cells.length+': permanent entry route before iron/food stock','stairs blocks verified south of door',{nearHomeOnly:true});
  if(canWorkAway&&autopilot.bed&&house.complete&&stairs.complete&&bot.health>14&&bot.food>10&&hostileDist>12&&ti.secToNight>300&&(!autopilot.memory.flatten||Date.now()-(autopilot.memory.flatten.checkedAtMs||0)>600000)) add('flatten_ground','low priority after food/tools/house/stairs: flatten door/stairs-south/return route hollows and protrusions','flatten record with filled/removed counts and coordinates',{maxBlocks:12,nearHomeOnly:true});
  if(canWorkAway&&autopilot.bed&&house.complete&&inv.stone_pickaxe&&!inv.iron_chestplate&&homeDist<=24&&ti.secToNight>420) add('mine_iron','bed+house done: iron via staircase only, near home daytime','iron >=24 or iron armor crafted',{count:12,maxDistance:24,nearHomeOnly:true});
  if(canWorkAway&&inv.iron_chestplate&&inv.flint_and_steel&&homeDist<=24) add('build_gate','iron gear + flint ready near home','portal blocks confirmed');
  if(!tasks.length) add(canWorkAway&&bot.health>10&&bot.food>8&&hostileDist>16&&ti.secToNight>300&&(inv.wooden_sword||inv.stone_sword||inv.iron_sword||hasPickaxe)?'hunt_food':'go_home',canWorkAway&&hostileDist>16?'maintain food stock near home only with weapon/tools and no nearby hostile':'wait/return home: nearby hostile or no weapon/tools for food stock hunt','food items >=4 or at home',{count:2,searchRadius:16,nearHomeOnly:true,maxDistance:16});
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
    case 'build_house': { const h=houseStatus(); return {ok:h.complete,evidence:`house missing ${h.missing.length}/${h.total}`}; }
    case 'build_stairs': { const st=stairsStatus(); return {ok:st.complete,evidence:`stairs missing ${st.missing.length}/${st.cells.length}`}; }
    default: return {ok:sk.status==='succeeded',evidence:sk.detail||sk.reason||''};
  }
}

function flattenTargetY(x,z,plan){ return plan.door.y-(z-plan.maxZ); }
function flattenProtectedCell(x,y,z,plan){
  if(x>=plan.minX&&x<=plan.maxX&&z>=plan.minZ&&z<=plan.maxZ) return true;
  try{ if(stairCells(plan).some(c=>c.x===x&&c.y===y&&c.z===z)) return true; }catch(_){}
  const b=bot.blockAt(new Vec3(x,y,z));
  if(b&&(PROTECTED_BLOCKS.has(b.name)||b.name.endsWith('_bed')||b.name.endsWith('_door')||b.name.endsWith('_sapling')||b.name==='farmland'||b.name==='wheat'||b.name.endsWith('_log')||b.name.endsWith('_planks'))) return true;
  for(const q of (autopilot.memory.saplings||[])) if(q.x===x&&q.z===z) return true;
  const f=autopilot.memory.farm; if(f&&x>=f.minX&&x<=f.maxX&&z>=f.minZ&&z<=f.maxZ) return true;
  return false;
}
async function flattenGround(params={},token){
  throwIfCancelled(token);
  const plan=housePlan(); const maxBlocks=Math.max(1,Math.min(24,params.maxBlocks||12));
  const ti=timeInfo(); const hostileDist=nearestHostileDistance();
  if(!params.force&&(ti.night||ti.secToNight<300||bot.health<=10||bot.food<=8||hostileDist<=12))
    return {ok:false,reason:`flatten deferred night=${ti.night} secToNight=${ti.secToNight} hp=${bot.health} food=${bot.food} hostile=${Math.round(hostileDist)}`};
  if(itemCount('dirt')+itemCount('cobblestone')<12) await withdrawFromChest({dirt:12,cobblestone:12},token).catch(e=>{throwIfCancelled(token); console.log('flatten withdraw fail',String(e.message||e));});
  await exitHouseIfInside(token).catch(e=>{throwIfCancelled(token);});
  const range={minX:plan.door.x-3,maxX:plan.door.x+5,minZ:plan.maxZ+1,maxZ:plan.maxZ+6};
  const filled=[],removed=[],skipped=[];
  const fillNames=['dirt','cobblestone','oak_planks','birch_planks','spruce_planks','jungle_planks','acacia_planks','dark_oak_planks','mangrove_planks','cherry_planks','bamboo_planks'];
  const cells=[];
  for(let z=plan.maxZ+3;z<=range.maxZ;z++) for(let x=plan.door.x+3;x<=range.maxX;x++) cells.push({x,z,east:true});
  for(let z=range.maxZ;z>=range.minZ;z--) for(let x=range.minX;x<=range.maxX;x++) if(!cells.some(c=>c.x===x&&c.z===z)) cells.push({x,z,east:false});
  outer:
  for(const cell of cells){
    if((filled.length+removed.length)>=maxBlocks) break;
    { const x=cell.x, z=cell.z;
      throwIfCancelled(token);
      const t2=timeInfo(); const hd=nearestHostileDistance();
      if(t2.night||t2.secToNight<180||bot.health<=10||bot.food<=8||hd<=8){ skipped.push({x,z,reason:'safety-stop'}); break outer; }
      const targetY=flattenTargetY(x,z,plan);
      let surface=null;
      for(let y=targetY+1;y>=targetY-8;y--){ const b=bot.blockAt(new Vec3(x,y,z)); if(b&&b.boundingBox==='block'){surface={y,name:b.name};break;} }
      if(!surface){ skipped.push({x,z,targetY,reason:'deep-void-not-filled'}); continue; }
      if(surface.y<targetY){
        for(let y=surface.y+1;y<=targetY&&(filled.length+removed.length)<maxBlocks;y++){
          if(flattenProtectedCell(x,y,z,plan)){skipped.push({x,y,z,reason:'protected'});continue;}
          const mat=fillNames.find(n=>itemCount(n)>(n.endsWith('_planks')?4:0));
          if(!mat){skipped.push({x,y,z,reason:'no-surplus-fill'});break;}
          try{ await gotoPos(x+0.5,surface.y+1,z+2.5,3.2,8000,token); }catch(e){throwIfCancelled(token);}
          if(Math.floor(bot.entity.position.x)===x&&Math.floor(bot.entity.position.z)===z){skipped.push({x,y,z,reason:'bot-standing-there'});continue;}
          try{ await placeItemAt(mat,x,y,z,'flatten'); filled.push({x,y,z,material:mat}); decisionLog('flatten-fill',`${mat} at ${x},${y},${z}`); }
          catch(e){ skipped.push({x,y,z,reason:String(e.message||e)}); break; }
        }
      } else if(surface.y>targetY&&surface.y-targetY<=2&&(itemCount('dirt')+itemCount('cobblestone')>=8)){
        const b=bot.blockAt(new Vec3(x,surface.y,z));
        if(b&&['dirt','grass_block','stone','cobblestone','gravel','sand'].includes(b.name)&&!flattenProtectedCell(x,surface.y,z,plan)){
          try{ await gotoPos(x+0.5,surface.y+1,z+2.5,3.2,8000,token); await equipToolFor(b); const beforeDirt=itemCount('dirt')+itemCount('cobblestone'); await bot.dig(b); removed.push({x,y:surface.y,z,name:b.name}); for(let pi=0;pi<12&&itemCount('dirt')+itemCount('cobblestone')<=beforeDirt;pi++){ const drop=Object.values(bot.entities).filter(e=>e&&e.position&&e.name==='item'&&e.position.distanceTo(bot.entity.position)<6).sort((a,b2)=>a.position.distanceTo(bot.entity.position)-b2.position.distanceTo(bot.entity.position))[0]; if(!drop) break; directMoveToward(drop.position,false); await new Promise(r=>setTimeout(r,300)); } clearControls(); decisionLog('flatten-remove',`${b.name} at ${x},${surface.y},${z}`); }
          catch(e){ throwIfCancelled(token); skipped.push({x,y:surface.y,z,reason:String(e.message||e)}); }
        }
      }
    }
  }
  const rec={range,filled,removed,skipped:skipped.slice(0,30),filledCount:filled.length,removedCount:removed.length,checkedAt:new Date().toISOString(),checkedAtMs:Date.now()};
  autopilot.memory.flatten=rec; saveAutopilotState();
  decisionLog('flatten-ground',`range x${range.minX}..${range.maxX} z${range.minZ}..${range.maxZ} filled ${filled.length} removed ${removed.length} skipped ${skipped.length}`);
  return {ok:filled.length+removed.length>0,reason:filled.length+removed.length?undefined:'no flatten change (protected/no surplus material/already flat)',...rec};
}


// ===== Chunk digging (separate flat test world; state kept apart from survival memory) =====
const CHUNK_DIG_STATE_FILE='chunk_dig_state.json';
function chunkDigLoadState(){ try{ return JSON.parse(fs.readFileSync(CHUNK_DIG_STATE_FILE,'utf8')); }catch(_){ return null; } }
function chunkDigSaveState(st){ st.updatedAt=new Date().toISOString(); try{ fs.writeFileSync(CHUNK_DIG_STATE_FILE,JSON.stringify(st,null,2)); }catch(e){ console.log('chunk dig state save fail',String(e.message||e)); } }

// Scaffold registry: every block the digging job places is recorded so it can be
// broken again while crossing / once it is no longer needed, instead of being
// left inside the pit. Persisted across layers and restarts.
const SCAFFOLD_FILE='scaffold_blocks.json';
let scaffoldRegistry=null;
function scaffoldLoad(){
  if(scaffoldRegistry) return scaffoldRegistry;
  try{ scaffoldRegistry=JSON.parse(fs.readFileSync(SCAFFOLD_FILE,'utf8')); }catch(_){ scaffoldRegistry=[]; }
  if(!Array.isArray(scaffoldRegistry)) scaffoldRegistry=[];
  return scaffoldRegistry;
}
function scaffoldSave(){ try{ fs.writeFileSync(SCAFFOLD_FILE,JSON.stringify(scaffoldRegistry||[])); }catch(e){ console.log('scaffold save fail',String(e.message||e)); } }
function scaffoldKey(x,y,z){ return x+','+y+','+z; }
function registerScaffold(x,y,z,mat,purpose){
  const list=scaffoldLoad(); const k=scaffoldKey(x,y,z);
  const old=list.find(e=>scaffoldKey(e.x,e.y,e.z)===k);
  if(old){ old.mat=mat; old.purpose=purpose; old.at=Date.now(); }
  else list.push({x,y,z,mat,purpose,at:Date.now()});
  scaffoldSave();
}
function unregisterScaffold(x,y,z){
  const list=scaffoldLoad(); const k=scaffoldKey(x,y,z);
  const next=list.filter(e=>scaffoldKey(e.x,e.y,e.z)!==k);
  if(next.length!==list.length){ scaffoldRegistry=next; scaffoldSave(); }
}
// Safe to break only when it is not holding the bot up, not the target cell or
// the floor the bot is about to stand on for it, within reach, still the same
// material we placed, and not plugging lava/water.
function scaffoldCleanupSafe(e,cell){
  if(!bot.entity?.position) return false;
  const bp=bot.entity.position.floored();
  if(e.x===bp.x&&e.z===bp.z&&e.y>=bp.y-1&&e.y<=bp.y+1) return false; // under feet / feet / head
  if(e.x===-177&&e.z===256) return false; // water column
  if(cell){
    if(e.x===cell.x&&e.y===cell.y&&e.z===cell.z) return false;
    if(e.y===cell.y&&Math.hypot(e.x-cell.x,e.z-cell.z)<=3) return false; // stand floor for target
  }
  const pos=new Vec3(e.x,e.y,e.z);
  if(bot.entity.position.distanceTo(pos.offset(0.5,0.5,0.5))>4.2) return false;
  const b=bot.blockAt(pos);
  if(!b||b.name!==e.mat||isProtectedBlock(b)) return false;
  for(const d of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0]]){
    const n=blockName(pos.offset(d[0],d[1],d[2]));
    if(n==='lava') return false;
  }
  if(blockName(pos.offset(0,1,0))==='water') return false;
  return true;
}
async function digScaffold(e,token,reason){
  const pos=new Vec3(e.x,e.y,e.z); const b=bot.blockAt(pos);
  if(!b||['air','cave_air'].includes(b.name)){ unregisterScaffold(e.x,e.y,e.z); return true; }
  try{
    await equipToolFor(b);
    await bot.lookAt(pos.offset(0.5,0.5,0.5),true).catch(()=>{});
    await safeDig(b,token);
  }catch(err){ throwIfCancelled(token); apEvent('chunk-dig-scaffold-cleanup-fail',e.x+','+e.y+','+e.z+' '+String(err.message||err)); return false; }
  const gone=['air','cave_air'].includes(blockName(pos));
  if(gone){ unregisterScaffold(e.x,e.y,e.z); apEvent('chunk-dig-scaffold-cleanup',reason+' '+e.mat+' at '+e.x+','+e.y+','+e.z); }
  return gone;
}
async function cleanupScaffolds(token,opts={}){
  const limit=opts.limit??2, olderThanMs=opts.olderThanMs??15000, cell=opts.cell||null, reason=opts.reason||'periodic';
  if(!bot.entity?.position) return 0;
  const now=Date.now();
  const bp0=bot.entity.position;
  const candidates=scaffoldLoad()
    .filter(e=>now-(e.at||0)>=olderThanMs&&Math.abs(e.x-bp0.x)<=5&&Math.abs(e.y-bp0.y)<=5&&Math.abs(e.z-bp0.z)<=5)
    .map(e=>({...e,dist:bp0.distanceTo(new Vec3(e.x+0.5,e.y+0.5,e.z+0.5))}))
    .filter(e=>e.dist<=4.2)
    .sort((a,b)=>a.dist-b.dist);
  let cleaned=0;
  for(const e of candidates){
    if(cleaned>=limit) break;
    throwIfCancelled(token);
    const cur=bot.blockAt(new Vec3(e.x,e.y,e.z));
    if(!cur||['air','cave_air'].includes(cur.name)){ unregisterScaffold(e.x,e.y,e.z); continue; }
    if(cur.name!==e.mat){ unregisterScaffold(e.x,e.y,e.z); continue; }
    if(!scaffoldCleanupSafe(e,cell)) continue;
    if(await digScaffold(e,token,reason)) cleaned++;
  }
  return cleaned;
}
function chunkDigCells(chunkX,chunkZ,yTop,yBottom){
  const cells=[];
  for(let y=yTop;y>=yBottom;y--){
    for(let rz=0;rz<16;rz++){
      const z=chunkZ*16+rz;
      const xs=[]; for(let rx=0;rx<16;rx++) xs.push(chunkX*16+rx);
      if(rz%2===0) xs.reverse(); // east-first snake: bot enters from east water column
      for(const x of xs) cells.push({x,y,z});
    }
  }
  return cells;
}
function openPitCells(xMin,xMax,zMin,zMax,yTop,yBottom){
  const cells=[];
  for(let y=yTop;y>=yBottom;y--){
    let row=0;
    for(let z=zMin;z<=zMax;z++,row++){
      const xs=[]; for(let x=xMin;x<=xMax;x++) xs.push(x);
      if(row%2) xs.reverse();
      for(const x of xs) cells.push({x,y,z});
    }
  }
  return cells;
}
let waterColumnCache={at:0,cols:{}};
let waterFailCooldown={at:0,targetY:null,x:0,y:0,z:0};
async function waterVerticalMove(targetY,token){ recordOpt('waterVerticalCall');
  if(!bot.entity?.position) return {ok:false,error:'no position'};
  if(Date.now()-waterFailCooldown.at<20000&&waterFailCooldown.targetY===targetY&&Math.hypot(bot.entity.position.x-waterFailCooldown.x,bot.entity.position.z-waterFailCooldown.z)<3&&Math.abs(bot.entity.position.y-waterFailCooldown.y)<3){
    recordOpt('waterVerticalCooldownSkip');
    return {ok:false,error:'water vertical cooldown',y:bot.entity.position.y};
  }
  if(Math.abs(targetY-bot.entity.position.y)<=3) return {ok:true,reason:'small height diff',y:bot.entity.position.y};
  const up=targetY>bot.entity.position.y;
  const failedCols=new Set();
  for(let segment=0;segment<6;segment++){
    throwIfCancelled(token);
    const p=bot.entity.position;
    if(Math.abs(p.y-targetY)<=1.2) break;
    let waters=[];
    try{ waters=bot.findBlocks({matching:b=>b&&(b.name==='water'||b.name==='bubble_column'),maxDistance:32,count:2000})||[]; }catch(_){}
    if(!waters.length) return {ok:false,error:'no nearby water',y:p.y};
    const cols=new Map();
    for(const w of waters){
      const k=w.x+','+w.z;
      if(!cols.has(k)) cols.set(k,{x:w.x,z:w.z,ys:[]});
      cols.get(k).ys.push(w.y);
    }
    // findBlocks can truncate before the known pit water columns; scan the
    // whole pit-edge rectangle directly.  A column whose water resumes above
    // a stone plug is NOT continuous: -178,258 has water at y64 but stone at
    // y62..63, which trapped the bot at y60.2.  Rank by the contiguous run
    // that contains/near the bot's current height, not by min/max water Y.
    const knownWaterList=[];
    for(let kx=-180;kx<=-176;kx++) for(let kz=255;kz<=260;kz++) knownWaterList.push([kx,kz]);
    if(!waterColumnCache.at||Date.now()-waterColumnCache.at>10000){
      waterColumnCache={at:Date.now(),cols:{}};
      for(const [kx,kz] of knownWaterList){
        const ys=[];
        for(let y=-64;y<=72;y++){ const b=bot.blockAt(new Vec3(kx,y,kz)); if(b&&(b.name==='water'||b.name==='bubble_column')) ys.push(y); }
        if(ys.length) waterColumnCache.cols[kx+','+kz]=ys;
      }
      recordOpt('waterColumnScan');
    } else recordOpt('waterColumnCacheHit');
    for(const [k,ys] of Object.entries(waterColumnCache.cols)){
      const [kx,kz]=k.split(',').map(Number);
      cols.set(k,{x:kx,z:kz,ys:[...ys]});
    }
    const knownWater=new Set(knownWaterList.map(([x,z])=>x+','+z));
    const candidates=[...cols.values()].map(c=>{
      c.ys=[...new Set(c.ys)].sort((a,b)=>a-b);
      c.minY=c.ys[0]; c.maxY=c.ys[c.ys.length-1];
      const runs=[];
      for(const y of c.ys){
        const last=runs[runs.length-1];
        if(last&&y===last.max+1) last.max=y;
        else runs.push({min:y,max:y});
      }
      runs.sort((a,b)=>{
        const da=p.y<a.min?a.min-p.y:p.y>a.max?p.y-a.max:0;
        const db=p.y<b.min?b.min-p.y:p.y>b.max?p.y-b.max:0;
        return da-db||(b.max-b.min)-(a.max-a.min);
      });
      const run=runs[0]||{min:c.minY,max:c.maxY};
      c.contiguousMin=run.min; c.contiguousMax=run.max;
      c.blockedAbove=blockName(new Vec3(c.x,run.max+1,c.z));
      c.blockedBelow=blockName(new Vec3(c.x,run.min-1,c.z));
      c.hd=Math.hypot(p.x-(c.x+0.5),p.z-(c.z+0.5));
      c.nearCurrent=run.min<=p.y+2&&run.max>=p.y-2;
      c.extension=up?run.max:-run.min;
      c.reaches=up?run.max>=targetY-3:run.min<=targetY+2;
      c.blocked=up?isSolid(c.blockedAbove):isSolid(c.blockedBelow);
      return c;
    }).filter(c=>(c.hd<=28||knownWater.has(c.x+','+c.z))&&c.nearCurrent&&!failedCols.has(c.x+','+c.z)&&(c.reaches||(up?c.contiguousMax>p.y+1:c.contiguousMin<p.y-1)));
    candidates.sort((a,b)=>(Number(b.reaches)-Number(a.reaches))||(Number(a.blocked)-Number(b.blocked))||((b.extension-b.hd*1.5)-(a.extension-a.hd*1.5))||(Number(knownWater.has(b.x+','+b.z))-Number(knownWater.has(a.x+','+a.z)))||(a.hd-b.hd));
    const best=candidates[0];
    if(!best){ if(up&&p.y>=targetY-4.5) break; return {ok:false,error:'no continuous water column extending toward target',y:p.y}; }
    const segmentTarget=up?Math.min(targetY,best.contiguousMax+0.8):Math.max(targetY,best.contiguousMin);
    apEvent('water-vertical',`segment ${segment} column ${best.x},${best.z} y ${p.y.toFixed(1)}->${segmentTarget} target ${targetY} contiguous ${best.contiguousMin}..${best.contiguousMax} blockedAbove=${best.blockedAbove} blockedBelow=${best.blockedBelow}`);
    // Reach the column: pathfind around bedrock/scaffold at the bottom, then swim to centre.
    const approachDist=Math.hypot(bot.entity.position.x-(best.x+0.5),bot.entity.position.z-(best.z+0.5));
    const feetNow=blockName(bot.entity.position.floored());
    const inWaterNow=['water','bubble_column'].includes(feetNow);
    if(approachDist>1.5&&!inWaterNow&&approachDist>3.5){
      try{ await gotoPos(best.x+0.5,Math.min(bot.entity.position.y,segmentTarget),best.z+0.5,0.8,20000,token); }catch(e){ throwIfCancelled(token); apEvent('water-vertical-approach-fail',best.x+','+best.z+' '+String(e.message||e)); }
      clearControls();
    }
    const centreDeadline=Date.now()+10000;
    while(Date.now()<centreDeadline&&Math.hypot(bot.entity.position.x-(best.x+0.5),bot.entity.position.z-(best.z+0.5))>0.45){
      throwIfCancelled(token);
      const q=bot.entity.position;
      await bot.lookAt(new Vec3(best.x+0.5,q.y+(up?1.5:-1),best.z+0.5),true).catch(()=>{});
      bot.setControlState('forward',true);
      bot.setControlState('jump',up);
      bot.setControlState('sneak',!up);
      bot.setControlState('sprint',false);
      await new Promise(r=>setTimeout(r,200));
    }
    const deadline=Date.now()+60000;
    const segmentStartY=bot.entity.position.y;
    let bestProgress=0,lastProgressAt=Date.now();
    while(Date.now()<deadline){
      throwIfCancelled(token);
      const q=bot.entity.position;
      if(Math.abs(q.y-segmentTarget)<=1.0) break;
      if(up?q.y>segmentTarget+1:q.y<segmentTarget-1) break;
      const progress=up?q.y-segmentStartY:segmentStartY-q.y;
      if(progress>bestProgress+0.3){ bestProgress=progress; lastProgressAt=Date.now(); }
      if(Date.now()-lastProgressAt>12000) break;
      await bot.lookAt(new Vec3(best.x+0.5,q.y+(up?2:-2),best.z+0.5),true).catch(()=>{});
      bot.setControlState('forward',Math.hypot(q.x-(best.x+0.5),q.z-(best.z+0.5))>0.25);
      bot.setControlState('jump',up);
      bot.setControlState('sneak',!up);
      bot.setControlState('sprint',false);
      await new Promise(r=>setTimeout(r,250));
    }
    clearControls();
    if(Math.abs(bot.entity.position.y-targetY)<=1.2) break;
    if(up&&bot.entity.position.y>=targetY-3.5) break;
    if(!up&&bot.entity.position.y<targetY-6){ apEvent('water-vertical-overshoot','y '+bot.entity.position.y.toFixed(1)+' target '+targetY); break; }
    if(up&&bot.entity.position.y>targetY+6){ apEvent('water-vertical-overshoot','y '+bot.entity.position.y.toFixed(1)+' target '+targetY); break; }
    const centreDist=Math.hypot(bot.entity.position.x-(best.x+0.5),bot.entity.position.z-(best.z+0.5));
    if(centreDist>1.2&&(up?bot.entity.position.y<p.y+2:bot.entity.position.y>p.y-2)){
      failedCols.add(best.x+','+best.z);
      apEvent('water-vertical-column-unreachable',best.x+','+best.z+' dist '+centreDist.toFixed(1)+' y '+bot.entity.position.y.toFixed(1));
      continue;
    }
    const netProgress=up?bot.entity.position.y-p.y:p.y-bot.entity.position.y;
    if(netProgress<2&&Math.abs(bot.entity.position.y-segmentTarget)>2){
      failedCols.add(best.x+','+best.z);
      apEvent('water-vertical-column-no-progress',best.x+','+best.z+' net '+netProgress.toFixed(1)+' y '+bot.entity.position.y.toFixed(1));
      continue;
    }
  }
  clearControls();
  // At the top, stand on solid footing before any horizontal target movement.
  if(up&&bot.entity.position.y>=targetY-4.5){
    const p=bot.entity.position;
    const stands=[];
    for(let dx=-3;dx<=3;dx++) for(let dz=-3;dz<=3;dz++){
      if(!dx&&!dz) continue;
      const fx=Math.floor(p.x)+dx,fz=Math.floor(p.z)+dz;
      for(const fy of [Math.round(targetY)-2,Math.round(targetY)-1,Math.round(targetY),Math.round(targetY)+1,Math.round(targetY)+2]){
        const floor=bot.blockAt(new Vec3(fx,fy-1,fz));
        if(!floor||floor.boundingBox!=='block') continue;
        if(!['air','cave_air'].includes(blockName(new Vec3(fx,fy,fz)))) continue;
        if(!['air','cave_air'].includes(blockName(new Vec3(fx,fy+1,fz)))) continue;
        stands.push({x:fx+0.5,y:fy,z:fz+0.5,dist:Math.hypot(p.x-(fx+0.5),p.z-(fz+0.5))+Math.abs(fy-targetY)});
        break;
      }
    }
    stands.sort((a,b)=>a.dist-b.dist);
    for(const st of stands.slice(0,4)){
      try{ await gotoPos(st.x,st.y,st.z,0.5,12000,token); }catch(e){ throwIfCancelled(token); }
      if(bot.entity.position.y>=st.y-1&&Math.hypot(bot.entity.position.x-st.x,bot.entity.position.z-st.z)<1.2){
        apEvent('water-vertical-footing',st.x+','+st.y+','+st.z);
        break;
      }
      if(bot.entity.position.y<targetY-4) break;
    }
  }
  const y=bot.entity.position.y;
  const ok=up?y>=targetY-3.5:Math.abs(y-targetY)<=2.5;
  if(!ok) waterFailCooldown={at:Date.now(),targetY,x:bot.entity.position.x,y,z:bot.entity.position.z};
  return {ok,y,error:ok?undefined:'water vertical move did not reach target height'};
}
function chunkDigPickaxe(){
  const picks=bot.inventory.items().filter(i=>i.name.endsWith('_pickaxe')).map(i=>{
    const max=i.maxDurability||0, used=i.durabilityUsed||0;
    return {item:i,remaining:max?max-used:9999};
  }).sort((a,b)=>b.remaining-a.remaining);
  return picks[0]||null;
}
async function chunkDigChestTrip(chestPos,token,reason){
  if(chunkDigRuntime) Object.assign(chunkDigRuntime,{phase:'chest-trip:'+reason,updatedAt:Date.now()});
  if(!chestPos) return {ok:false,error:'no chest configured'};
  if(Array.isArray(chestPos)){
    const deposited={},withdrawn={}; let last=null;
    for(const cp of chestPos){
      const r=await chunkDigChestTrip(cp,token,reason); last=r;
      for(const [k,v] of Object.entries(r.deposited||{})) deposited[k]=(deposited[k]||0)+v;
      for(const [k,v] of Object.entries(r.withdrawn||{})) withdrawn[k]=(withdrawn[k]||0)+v;
      if(r.ok) return {ok:true,deposited,withdrawn,chest:cp};
      if(Object.keys(deposited).length&&(bot.inventory.emptySlotCount?bot.inventory.emptySlotCount():0)>6) return {ok:true,deposited,withdrawn,chest:cp,partial:true};
      if(!/chest full|approach failed|chest block not found/.test(String(r.error||''))) break;
    }
    return {ok:false,error:last?.error||'upper chest deposit failed',deposited,withdrawn};
  }
  if(Math.abs(chestPos.y-bot.entity.position.y)>3){
    const wr=await waterVerticalMove(chestPos.y,token).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
    apEvent('chunk-dig-water-to-chest',JSON.stringify(wr));
  }
  if(bot.entity.position.y<chestPos.y-1){
    const stair=await chunkDigStairRecovery(token,chestPos.y,[-1,0]).catch(e=>{throwIfCancelled(token);return false;});
    apEvent('chunk-dig-chest-stair-exit',String(stair)+' y '+bot.entity.position.y.toFixed(1)+' target '+chestPos.y);
    await cleanupScaffolds(token,{limit:8,olderThanMs:0,reason:'chest-exit-crossed'}).catch(e=>{throwIfCancelled(token);});
  }
  const center=new Vec3(chestPos.x+0.5,chestPos.y+0.5,chestPos.z+0.5);
  // stand adjacent to chest
  let approached=bot.entity.position.distanceTo(center)<=4.5;
  if(!approached&&chestPos.y>=68&&bot.entity.position.y>=63){
    // North ground (y=66, z=255) is solid, but from the water-exit footing
    // (-174.5,66,262.5) the direct waypoint (-178,66,255) crosses the pit
    // and pathfinding makes no progress.  First stay on the solid east edge,
    // go north to z=255, and only then head west along the north ground.
    const allWaypoints=[[-175.5,66,262.5],[-175.5,66,255.5],[-178,66,255],[-186,66,255],[-194,66,255],[chestPos.x+0.5,66,255.5]];
    // Route runs east->west; if stair recovery already brought the bot west
    // of a waypoint, going back east crosses the pit and causes falls.
    const waypoints=allWaypoints.filter(([wx,wy,wz],i)=>i===allWaypoints.length-1||bot.entity.position.x>wx+1);
    apEvent("chunk-dig-chest-north-route-plan","from "+bot.entity.position.x.toFixed(1)+","+bot.entity.position.y.toFixed(1)+","+bot.entity.position.z.toFixed(1)+" waypoints "+waypoints.length+"/"+allWaypoints.length);
    for(const [wx,wy,wz] of waypoints){
      throwIfCancelled(token);
      if(Math.hypot(bot.entity.position.x-wx,bot.entity.position.z-wz)<1.5) continue;
      try{ await gotoPos(wx,wy,wz,0.8,12000,token); }catch(e){ throwIfCancelled(token); apEvent('chunk-dig-chest-north-route-fail',wx+','+wy+','+wz+' '+String(e.message||e)); }
      apEvent('chunk-dig-chest-north-route',wx+','+wy+','+wz+' pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
      if(bot.entity.position.y<60) break;
    }
    if(bot.entity.position.distanceTo(center)<=4.5) approached=true;
  }
  if(!approached){
    for(const [dx,dz,dy] of [[0,-3,-2],[1,-3,-2],[-1,-3,-2],[0,-4,-2],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[1,1,0],[-1,-1,0]]){
      throwIfCancelled(token);
      try{ await gotoPos(chestPos.x+dx+0.5,chestPos.y+dy,chestPos.z+dz+0.5,0.7,20000,token); }catch(e){ throwIfCancelled(token); }
      if(bot.entity.position.distanceTo(center)<=4.5){ approached=true; break; }
    }
  }
  if(!approached){
    // Existing terrain / ladder / water only; never pillar with placed blocks.
    try{ await gotoPos(chestPos.x-2.5,chestPos.y,chestPos.z+0.5,0.7,30000,token); }catch(e){ throwIfCancelled(token); }
    if(bot.entity.position.distanceTo(center)<=4.5) approached=true;
    for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1]]){
      throwIfCancelled(token);
      try{ await gotoPos(chestPos.x+dx+0.5,chestPos.y,chestPos.z+dz+0.5,0.7,20000,token); }catch(e){ throwIfCancelled(token); }
      if(bot.entity.position.distanceTo(center)<=4.5){ approached=true; break; }
    }
  }
  if(!approached){
    const deadline=Date.now()+25000;
    while(Date.now()<deadline&&bot.entity.position.distanceTo(center)>4.5){
      throwIfCancelled(token);
      directMoveToward({x:center.x,y:bot.entity.position.y,z:center.z},false);
      await new Promise(r=>setTimeout(r,250));
    }
    clearControls();
    if(bot.entity.position.distanceTo(center)<=4.5) approached=true;
  }
  if(!approached) return {ok:false,error:'chest approach failed'};
  const block=bot.blockAt(new Vec3(chestPos.x,chestPos.y,chestPos.z));
  if(!block||!['chest','trapped_chest','barrel'].includes(block.name)) return {ok:false,error:'chest block not found: '+(block?block.name:'null')};
  await bot.lookAt(center,true);
  const chest=await withTimeout(bot.openChest(block),8000,'open chunk chest');
  const deposited={}, withdrawn={}; let chestFull=false;
  try{
    const keepNames=new Set(['netherite_pickaxe','diamond_pickaxe','iron_pickaxe','stone_pickaxe','wooden_pickaxe','golden_pickaxe','netherite_shovel','diamond_shovel','iron_shovel','stone_shovel','netherite_sword','diamond_sword','iron_sword','stone_sword','netherite_axe','diamond_axe','iron_axe','stone_axe']); let keptFood=0;
    for(const item of [...bot.inventory.items()]){
      throwIfCancelled(token);
      if(keepNames.has(item.name)) continue;
      if(FOOD_ITEM_NAMES.includes(item.name)){
        const keep=Math.max(0,Math.min(item.count,64-keptFood));
        keptFood+=keep;
        if(keep>=item.count) continue;
        const move=item.count-keep;
        try{ await chest.deposit(item.type,null,move); }
        catch(e){ if(/destination full/i.test(String(e.message||e))){ apEvent('chunk-dig-chest-full',item.name); chestFull=true; continue; } throw e; }
        deposited[item.name]=(deposited[item.name]||0)+move;
        continue;
      }
      let move=item.count;
      try{ await chest.deposit(item.type,null,move); }
      catch(e){ if(/destination full/i.test(String(e.message||e))){ apEvent('chunk-dig-chest-full',item.name); chestFull=true; continue; } throw e; }
      deposited[item.name]=(deposited[item.name]||0)+move;
    }
    // withdraw a spare pickaxe / food if needed
    const pick=chunkDigPickaxe();
    if(!pick||pick.remaining<=20){
      const spare=chest.containerItems().find(i=>i.name.endsWith('_pickaxe'));
      if(spare){ await chest.withdraw(spare.type,null,1); withdrawn[spare.name]=1; }
    }
    const foodHave=FOOD_ITEM_NAMES.reduce((a,n)=>a+itemCount(n),0);
    if(foodHave<8){
      for(const name of ['cooked_beef','bread','baked_potato','cooked_porkchop']){
        const it=chest.containerItems().find(i=>i.name===name);
        if(it){ const take=Math.min(it.count,16-foodHave); await chest.withdraw(it.type,null,take); withdrawn[name]=take; break; }
      }
    }
  } finally { try{chest.close();}catch(_){} }
  apEvent('chunk-dig-chest',reason+' deposited '+JSON.stringify(deposited)+' withdrawn '+JSON.stringify(withdrawn)+(chestFull?' chestFull':''));
  if(chestFull&&!Object.keys(deposited).length){
    try{ { const text='保管チェストがいっぱいです。持ち物いっぱいのまま掘削を続けます。空けるか次の保管先を!付きで教えてください。'; bot.chat(text); console.log('minecraft-chat-sent',JSON.stringify({time:new Date().toISOString(),message:text})); } }catch(_){}
    return {ok:false,error:'chest full',deposited,withdrawn};
  }
  return {ok:true,deposited,withdrawn};
}
async function chunkDigScaffoldEscape(token,cell){
  // Hard no-scaffold rule: never place escape/bridge/stair blocks.
  return false;
}
let ladderCache={at:0,list:[]};
async function chunkDigLadderClimb(token,targetY){
  recordOpt('ladderClimbCall');
  let ladders=[];
  if(Date.now()-ladderCache.at<15000&&ladderCache.list.length){ ladders=ladderCache.list; recordOpt('ladderCacheHit'); }
  else { try{ ladders=bot.findBlocks({matching:b=>b&&b.name==="ladder",maxDistance:48,count:300})||[]; }catch(_){} ladderCache={at:Date.now(),list:ladders}; }
  if(!ladders.length) return {ok:false,error:"no ladder"};
  const cols=new Map();
  for(const p of ladders){ const k=p.x+","+p.z; if(!cols.has(k)) cols.set(k,[]); cols.get(k).push(p); }
  const p0=bot.entity.position;
  const candidates=[...cols.values()].map(ps=>({x:ps[0].x,z:ps[0].z,minY:Math.min(...ps.map(p=>p.y)),maxY:Math.max(...ps.map(p=>p.y)),dist:Math.hypot(p0.x-(ps[0].x+0.5),p0.z-(ps[0].z+0.5))}))
    .filter(c=>c.maxY>=targetY&&c.minY<=p0.y+2).sort((a,b)=>a.dist-b.dist);
  if(!candidates.length) return {ok:false,error:"no ladder reaching target"};
  const c=candidates[0];
  const baseBlock=bot.blockAt(new Vec3(c.x,Math.max(c.minY,Math.floor(p0.y)),c.z));
  const facing=baseBlock?.getProperties?.().facing;
  const support={west:[1,0],east:[-1,0],south:[0,-1],north:[0,1]}[facing]||[1,0];
  apEvent("chunk-dig-ladder","column "+c.x+","+c.z+" y "+c.minY+".."+c.maxY+" facing "+facing+" target "+targetY);
  const base={x:c.x-support[0]+0.5,y:Math.max(c.minY,p0.y),z:c.z-support[1]+0.5};
  autopilot.plan=planAStar(base);
  const baseDeadline=Date.now()+8000;
  while(Date.now()<baseDeadline&&Math.hypot(bot.entity.position.x-base.x,bot.entity.position.z-base.z)>0.45){
    throwIfCancelled(token);
    directMoveToward(base,false);
    await new Promise(r=>setTimeout(r,200));
  }
  clearControls();
  if(Math.hypot(bot.entity.position.x-base.x,bot.entity.position.z-base.z)>0.75) return {ok:false,error:"ladder base unreachable",x:c.x,z:c.z,y:bot.entity.position.y};
  apEvent("chunk-dig-ladder-base","pos "+bot.entity.position.x.toFixed(1)+","+bot.entity.position.y.toFixed(1)+","+bot.entity.position.z.toFixed(1));
  const deadline=Date.now()+30000;
  let lastY=bot.entity.position.y,lastMove=Date.now();
  while(Date.now()<deadline&&bot.entity.position.y<targetY){
    throwIfCancelled(token);
    const q=bot.entity.position;
    if(q.y>lastY+0.3){ lastY=q.y; lastMove=Date.now(); }
    if(Date.now()-lastMove>6000) break;
    await bot.lookAt(new Vec3(c.x+0.5+support[0],q.y+2,c.z+0.5+support[1]),true).catch(()=>{});
    bot.setControlState("forward",true);
    bot.setControlState("jump",Date.now()-lastMove>2500);
    bot.setControlState("sprint",false);
    await new Promise(r=>setTimeout(r,250));
  }
  clearControls();
  // Step onto footing at top before moving to target.
  if(bot.entity.position.y>=targetY-1){
    for(const [dx,dz] of [[support[0],support[1]],[1,0],[-1,0],[0,1],[0,-1]]){
      const fx=c.x+dx,fz=c.z+dz;
      const floor=bot.blockAt(new Vec3(fx,targetY-1,fz));
      if(floor&&floor.boundingBox==="block"&&["air","cave_air"].includes(blockName(new Vec3(fx,targetY,fz)))){
        try{ await gotoPos(fx+0.5,targetY,fz+0.5,0.5,15000,token); }catch(e){ throwIfCancelled(token); }
        break;
      }
    }
  }
  return {ok:bot.entity.position.y>=targetY-1,x:c.x,z:c.z,minY:c.minY,maxY:c.maxY,y:bot.entity.position.y};
}

async function chunkDigStairRecovery(token,targetY,preferDir=null){
  if(!bot.entity?.position||bot.entity.position.y>=targetY-1) return true;
  if(bot.food<=14){ const r=await eatBest().catch(e=>({ok:false,error:String(e.message||e)})); if(r.ok) apEvent('chunk-dig-existing-step-eat',r.ate+' food '+bot.food); }
  throwIfCancelled(token);
  const ladder=await chunkDigLadderClimb(token,targetY).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
  apEvent('chunk-dig-existing-ladder-result',JSON.stringify(ladder));
  if(ladder.ok||bot.entity.position.y>=targetY-1) return true;
  const dirs=[[1,0],[-1,0],[0,1],[0,-1]];
  const startY=bot.entity.position.y;
  const visited=new Map();
  const passable=n=>['air','cave_air'].includes(n);
  const lavaNear=pos=>[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0],[0,-1,0]].some(d=>blockName(pos.offset(d[0],d[1],d[2]))==='lava');
  for(let step=0;step<112&&bot.entity.position.y<targetY-1;step++){
    throwIfCancelled(token);
    if(bot.food<=14){ const r=await eatBest().catch(e=>({ok:false,error:String(e.message||e)})); if(r.ok) apEvent('chunk-dig-existing-step-eat',r.ate+' food '+bot.food); }
    if(bot.entity.position.y<startY-3){ apEvent('chunk-dig-existing-step-abort-drop','y '+startY.toFixed(1)+'->'+bot.entity.position.y.toFixed(1)); clearControls(); return false; }
    const bp=bot.entity.position.floored();
    const beforeY=bot.entity.position.y;
    const ordered=preferDir?[preferDir,[0,-1],[1,0],[0,1],[-1,0]].filter((d,i,a)=>a.findIndex(e=>e[0]===d[0]&&e[1]===d[1])===i):dirs.slice(step%4).concat(dirs.slice(0,step%4));
    let moved=false;
    for(const [dx,dz] of ordered){
      throwIfCancelled(token);
      const tx=bp.x+dx,tz=bp.z+dz,ty=bp.y;
      if(tx<-212||tx>-173||tz<252||tz>275) continue;
      const stepPos=new Vec3(tx,ty,tz);
      const stepBlock=bot.blockAt(stepPos);
      if(!stepBlock||stepBlock.boundingBox!=='block'||['lava','water','bubble_column'].includes(stepBlock.name)) continue;
      if(stepBlock.name!=='barrel'&&isProtectedBlock(stepBlock)) continue;
      if(lavaNear(stepPos)) continue;
      if(!passable(blockName(new Vec3(tx,ty+1,tz)))||!passable(blockName(new Vec3(tx,ty+2,tz)))) continue;
      const stepStart={x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z};
      await bot.lookAt(new Vec3(tx+0.5,ty+1,tz+0.5),true).catch(()=>{});
      bot.setControlState('forward',true); bot.setControlState('jump',true); bot.setControlState('sprint',false);
      for(let tick=0;tick<16;tick++){
        throwIfCancelled(token);
        await new Promise(r=>setTimeout(r,100));
        const q=bot.entity.position;
        if(q.y>=beforeY+0.8&&Math.hypot(q.x-(tx+0.5),q.z-(tz+0.5))<=0.55) break;
        if(q.y<beforeY-1.2) break;
        if(Math.hypot(q.x-stepStart.x,q.z-stepStart.z)>1.8) break;
      }
      clearControls();
      if(bot.entity.position.y<beforeY-1.2){ apEvent('chunk-dig-existing-step-abort-route','pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1)); return false; }
      if(bot.entity.position.y>=beforeY+0.8){ moved=true; break; }
    }
    apEvent('chunk-dig-existing-step','y '+beforeY.toFixed(1)+'->'+bot.entity.position.y.toFixed(1)+' target '+targetY);
    if(moved){
      await cleanupScaffolds(token,{limit:8,olderThanMs:0,reason:'existing-step-crossed'}).catch(e=>{throwIfCancelled(token);});
      continue;
    }
    let sidestepped=false;
    for(const [dx,dz] of dirs){
      throwIfCancelled(token);
      const tx=bp.x+dx,tz=bp.z+dz;
      const key=tx+','+bp.y+','+tz;
      if((visited.get(key)||0)>=2) continue;
      if(!passable(blockName(new Vec3(tx,bp.y,tz)))||!passable(blockName(new Vec3(tx,bp.y+1,tz)))) continue;
      const below=bot.blockAt(new Vec3(tx,bp.y-1,tz));
      if(!below||below.boundingBox!=='block'||['lava','water','bubble_column'].includes(below.name)) continue;
      if(below.name!=='barrel'&&isProtectedBlock(below)) continue;
      visited.set(key,(visited.get(key)||0)+1);
      try{ await gotoPos(tx+0.5,bp.y,tz+0.5,0.45,4000,token); }catch(e){ throwIfCancelled(token); }
      clearControls();
      if(Math.hypot(bot.entity.position.x-(tx+0.5),bot.entity.position.z-(tz+0.5))<0.8&&bot.entity.position.y>=beforeY-1.2){ sidestepped=true; break; }
    }
    if(!sidestepped){
      if(targetY-bot.entity.position.y>8){
        const dugOut=await chunkDigDigOutStep(token).catch(e=>{throwIfCancelled(token);return false;});
        apEvent('chunk-dig-digout-result',String(dugOut)+' pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
        if(dugOut) continue;
      }
      return false;
    }
  }
  return bot.entity.position.y>=targetY-1;
}
// Deep-fall trench escape: dig adjacent existing blocks (feet+head) to tunnel
// toward the east pit / water elevator.  No placement, no protected blocks,
// no bedrock, no lava-adjacent, stays inside the west chunk bounds.
async function chunkDigDigOutStep(token){
  const bp=bot.entity.position.floored();
  const dirs=[[1,0],[0,-1],[0,1],[-1,0]];
  for(const [dx,dz] of dirs){
    throwIfCancelled(token);
    const tx=bp.x+dx,tz=bp.z+dz;
    if(tx<-208||tx>-193||tz<256||tz>271) continue;
    const feetPos=new Vec3(tx,bp.y,tz),headPos=new Vec3(tx,bp.y+1,tz),floorPos=new Vec3(tx,bp.y-1,tz);
    const floor=bot.blockAt(floorPos);
    if(!floor||floor.boundingBox!=='block'||['lava','water','bubble_column'].includes(floor.name)) continue;
    let bad=false;
    for(const pos of [feetPos,headPos]){
      const b=bot.blockAt(pos);
      if(!b||b.name==='bedrock'||b.name==='lava'||b.name==='water'||b.name==='bubble_column') { bad=true; break; }
      if(b.name!=='barrel'&&isProtectedBlock(b)) { bad=true; break; }
      for(const d of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0],[0,-1,0]]){
        if(blockName(pos.offset(d[0],d[1],d[2]))==='lava'){ bad=true; break; }
      }
      if(bad) break;
    }
    if(bad) continue;
    const feetBlock=bot.blockAt(feetPos),headBlock=bot.blockAt(headPos);
    if(['air','cave_air'].includes(feetBlock.name)&&['air','cave_air'].includes(headBlock.name)) continue; // sidestep handles open cells
    try{
      for(const pos of [headPos,feetPos]){
        const b=bot.blockAt(pos);
        if(b&&!['air','cave_air'].includes(b.name)){
          await equipToolFor(b);
          await bot.lookAt(pos.offset(0.5,0.5,0.5),true).catch(()=>{});
          await safeDig(b,token);
          apEvent('chunk-dig-digout',b.name+' at '+pos.x+','+pos.y+','+pos.z);
          recordOpt('digOutBlock');
        }
      }
    }catch(e){ throwIfCancelled(token); apEvent('chunk-dig-digout-fail',tx+','+bp.y+','+tz+' '+String(e.message||e)); continue; }
    try{ await gotoPos(tx+0.5,bp.y,tz+0.5,0.45,4000,token); }catch(e){ throwIfCancelled(token); }
    clearControls();
    if(Math.hypot(bot.entity.position.x-(tx+0.5),bot.entity.position.z-(tz+0.5))<0.8&&bot.entity.position.y>=bp.y-1.2) return true;
    directMoveToward(new Vec3(tx+0.5,bp.y,tz+0.5),false);
    await new Promise(r=>setTimeout(r,700)); clearControls();
    if(Math.hypot(bot.entity.position.x-(tx+0.5),bot.entity.position.z-(tz+0.5))<0.8&&bot.entity.position.y>=bp.y-1.2) return true;
  }
  return false;
}
async function chunkDigFallRecovery(token,targetY){
  if(!bot.entity?.position||bot.entity.position.y>=targetY-1) return true;
  const fallStartY=bot.entity.position.y; recordOpt('fallRecoveryCall');
  apEvent('chunk-dig-fall-recovery','no-scaffold y '+bot.entity.position.y.toFixed(1)+' -> '+targetY);
  if(bot.food<=14){ const r=await eatBest().catch(e=>({ok:false,error:String(e.message||e)})); if(r.ok) apEvent('chunk-dig-fall-eat',r.ate+' food '+bot.food); }
  throwIfCancelled(token);
  let wr=await waterVerticalMove(targetY,token).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
  apEvent('chunk-dig-fall-water-first',JSON.stringify(wr));
  if(bot.entity.position.y>=targetY-1) return true;
  let ladder=await chunkDigLadderClimb(token,targetY).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
  apEvent('chunk-dig-fall-ladder',JSON.stringify(ladder));
  if(ladder.ok||bot.entity.position.y>=targetY-1) return true;
  const stair=await chunkDigStairRecovery(token,targetY).catch(e=>{throwIfCancelled(token);return false;});
  apEvent('chunk-dig-existing-step-result',String(stair)+' y '+bot.entity.position.y.toFixed(1));
  if(stair||bot.entity.position.y>=targetY-1) return true;
  const yAfterFirstRound=bot.entity.position.y;
  if(yAfterFirstRound<=fallStartY+0.5&&targetY-yAfterFirstRound>8){
    // No vertical progress at all: repeating water/ladder only burns time.
    // One dig-out tunnel attempt toward the east pit, then give up fast.
    let dugOut=false;
    for(let i=0;i<24&&bot.entity.position.x<-193;i++){
      dugOut=await chunkDigDigOutStep(token).catch(e=>{throwIfCancelled(token);return false;});
      if(!dugOut) break;
    }
    apEvent('chunk-dig-fall-digout',String(dugOut)+' pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
    if(bot.entity.position.x>=-194){
      wr=await waterVerticalMove(targetY,token).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
      apEvent('chunk-dig-fall-water-after-digout',JSON.stringify(wr));
      if(bot.entity.position.y>=targetY-1) return true;
    }
    recordOptFailure('recovery-incomplete zero-progress');
    apEvent('chunk-dig-no-scaffold-recovery-incomplete','y '+bot.entity.position.y.toFixed(1)+' target '+targetY+' zero-progress early exit');
    return false;
  }
  if(bot.food<=14){ const r=await eatBest().catch(e=>({ok:false,error:String(e.message||e)})); if(r.ok) apEvent('chunk-dig-fall-eat',r.ate+' food '+bot.food); }
  wr=await waterVerticalMove(targetY,token).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
  apEvent('chunk-dig-fall-water',JSON.stringify(wr));
  if(bot.entity.position.y>=targetY-1) return true;
  ladder=await chunkDigLadderClimb(token,targetY).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
  apEvent('chunk-dig-fall-ladder-retry',JSON.stringify(ladder));
  const ok=ladder.ok||bot.entity.position.y>=targetY-1;
  if(!ok) apEvent('chunk-dig-no-scaffold-recovery-incomplete','y '+bot.entity.position.y.toFixed(1)+' target '+targetY+' water/ladder/existing terrain only');
  return ok;
}

async function chunkDigDescendScaffold(token,targetY,cell){
  // Hard no-scaffold rule: descending may use water, ladders, existing
  // terrain, or digging an existing stair; never placed scaffold floors.
  return false;
}

async function chunkDigDescendStair(token,targetY,cell){
  if(!bot.entity?.position||bot.entity.position.y<=targetY) return true;
  const minX=Math.floor(cell.x/16)*16,maxX=minX+15,minZ=Math.floor(cell.z/16)*16,maxZ=minZ+15;
  const protectedForDig=(b)=>!!b&&b.name!=="barrel"&&isProtectedBlock(b);
  const lavaNear=(pos)=>[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0],[0,-1,0]].some(d=>blockName(pos.offset(d[0],d[1],d[2]))==="lava");
  for(let step=0;step<40&&bot.entity.position.y>targetY;step++){
    throwIfCancelled(token);
    const bp=bot.entity.position.floored(); const beforeY=bot.entity.position.y; let moved=false;
    const toward=[Math.sign(cell.x-bp.x),Math.sign(cell.z-bp.z)];
    const dirs=[[1,0],[-1,0],[0,1],[0,-1]].sort((a,b)=>(b[0]*toward[0]+b[1]*toward[1])-(a[0]*toward[0]+a[1]*toward[1]));
    for(const [dx,dz] of dirs){
      throwIfCancelled(token);
      const tx=bp.x+dx,tz=bp.z+dz;
      if(tx<minX-1||tx>maxX+1||tz<minZ-1||tz>maxZ+1) continue;
      const below=bot.blockAt(new Vec3(tx,bp.y-2,tz));
      if(!below||below.boundingBox!=="block"||below.name==="lava") continue;
      const positions=[new Vec3(tx,bp.y+1,tz),new Vec3(tx,bp.y,tz),new Vec3(tx,bp.y-1,tz)];
      let bad=false;
      for(const pos of positions){
        const b=bot.blockAt(pos);
        if(!b||protectedForDig(b)||b.name==="lava"||lavaNear(pos)){ bad=true; break; }
      }
      if(bad) continue;
      try{
        for(const pos of positions){
          const b=bot.blockAt(pos);
          if(b&&!["air","cave_air","water"].includes(b.name)){
            await equipToolFor(b);
            await bot.lookAt(pos.offset(0.5,0.5,0.5),true).catch(()=>{});
            await safeDig(b,token);
            apEvent("chunk-dig-descend-dig",b.name+" at "+pos.x+","+pos.y+","+pos.z);
          }
        }
      }catch(e){ throwIfCancelled(token); apEvent("chunk-dig-descend-fail",tx+","+bp.y+","+tz+" "+String(e.message||e)); continue; }
      try{ await gotoPos(tx+0.5,bp.y-1,tz+0.5,0.45,5000,token); }catch(e){ throwIfCancelled(token); }
      clearControls();
      if(bot.entity.position.y<=beforeY-0.8){ moved=true; break; }
      directMoveToward(new Vec3(tx+0.5,bp.y-1,tz+0.5),false);
      await new Promise(r=>setTimeout(r,900)); clearControls();
      if(bot.entity.position.y<=beforeY-0.8){ moved=true; break; }
    }
    apEvent("chunk-dig-descend-stair","y "+beforeY.toFixed(1)+"->"+bot.entity.position.y.toFixed(1)+" target "+targetY);
    if(!moved) return false;
  }
  return bot.entity.position.y<=targetY+1;
}


async function chunkDigBridgeToward(token,cell){
  if(!bot.entity?.position) return false;
  const startDist=Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5));
  const passable=n=>['air','cave_air'].includes(n);
  const lavaNear=pos=>[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0],[0,-1,0]].some(d=>blockName(pos.offset(d[0],d[1],d[2]))==='lava');
  for(let step=0;step<40;step++){
    throwIfCancelled(token);
    if(bot.food<=14){ const r=await eatBest().catch(e=>({ok:false,error:String(e.message||e)})); if(r.ok) apEvent('chunk-dig-existing-route-eat',r.ate+' food '+bot.food); }
    const bp=bot.entity.position.floored();
    const dist=Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5));
    if(dist<=3.5) break;
    const dx=cell.x-bp.x,dz=cell.z-bp.z;
    const dirs=[[1,0],[-1,0],[0,1],[0,-1]].sort((a,b)=>(b[0]*Math.sign(dx)+b[1]*Math.sign(dz))-(a[0]*Math.sign(dx)+a[1]*Math.sign(dz)));
    let moved=false;
    for(const [mx,mz] of dirs){
      if(!mx&&!mz) continue;
      throwIfCancelled(token);
      const tx=bp.x+mx,tz=bp.z+mz;
      const feet=new Vec3(tx,bp.y,tz),head=new Vec3(tx,bp.y+1,tz),floor=new Vec3(tx,bp.y-1,tz);
      const fb=bot.blockAt(floor);
      if(!fb||fb.boundingBox!=='block'||['lava','water','bubble_column'].includes(fb.name)) continue;
      if(fb.name!=='barrel'&&isProtectedBlock(fb)) continue;
      if(lavaNear(floor)) continue;
      if(!passable(blockName(feet))||!passable(blockName(head))) continue;
      const before={x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z};
      const beforeDist=Math.hypot(before.x-(cell.x+0.5),before.z-(cell.z+0.5));
      try{ await gotoPos(tx+0.5,bp.y,tz+0.5,0.45,2500,token); }catch(e){ throwIfCancelled(token); }
      clearControls();
      const closer=Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5))<beforeDist-0.3&&bot.entity.position.y>=before.y-1.2;
      if(closer){ moved=true; break; }
      if(Math.hypot(bot.entity.position.x-before.x,bot.entity.position.z-before.z)>2.5||bot.entity.position.y<before.y-1.2){
        apEvent('chunk-dig-existing-route-abort','routed away/fell pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
        return false;
      }
      directMoveToward(new Vec3(tx+0.5,bp.y,tz+0.5),false);
      await new Promise(r=>setTimeout(r,700)); clearControls();
      if(Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5))<beforeDist-0.3&&bot.entity.position.y>=before.y-1.2){ moved=true; break; }
    }
    apEvent('chunk-dig-existing-route','dist '+dist.toFixed(1)+' pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
    if(moved) await cleanupScaffolds(token,{limit:8,olderThanMs:0,cell,reason:'existing-route-crossed'}).catch(e=>{throwIfCancelled(token);});
    if(!moved) break;
  }
  const endDist=Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5));
  return Math.abs(bot.entity.position.y-(cell.y+1))<=4 && (endDist<=4.2||endDist<startDist-1);
}

async function chunkDigSkill(sk,token){
  const p=sk.params||{};
  const chunkX=p.chunkX??0, chunkZ=p.chunkZ??0;
  const yTop=p.yTop??0, yBottom=p.yBottom??yTop;
  const maxBlocks=p.maxBlocks||256;
  const chestPos=(autopilot.memory?.chunkDigNoChest||fs.existsSync('no_chest.flag'))?null:(p.chest||null);
  const bounds=p.bounds?{
    xMin:Math.min(p.bounds.xMin,p.bounds.xMax),xMax:Math.max(p.bounds.xMin,p.bounds.xMax),
    zMin:Math.min(p.bounds.zMin,p.bounds.zMax),zMax:Math.max(p.bounds.zMin,p.bounds.zMax)
  }:null;
  const cells=bounds?openPitCells(bounds.xMin,bounds.xMax,bounds.zMin,bounds.zMax,yTop,yBottom):chunkDigCells(chunkX,chunkZ,yTop,yBottom);
  let st=chunkDigLoadState();
  const sameJob=st&&st.chunkX===chunkX&&st.chunkZ===chunkZ&&st.yTop===yTop&&st.yBottom===yBottom&&JSON.stringify(st.bounds||null)===JSON.stringify(bounds);
  if(!sameJob||p.reset) st={chunkX,chunkZ,bounds,yTop,yBottom,nextIndex:0,dug:0,skipped:0,hazards:[],chestTrips:0,startedAt:new Date().toISOString(),runs:0};
  st.runs=(st.runs||0)+1;
  const runStart=Date.now(); let dugThisRun=0, skippedThisRun=0, stuck=0, scaffoldRetryIndex=-1, scaffoldRetryCount=0, chestTripCooldownUntil=0, bridgeRetryIndex=-1, bridgeRetryCount=0, fallRecoveryFailures=0;
  chunkDigRuntime={chunkX,chunkZ,yTop,yBottom,target:null,block:null,phase:'starting',nextIndex:st.nextIndex,total:cells.length,updatedAt:Date.now()};
  const finish=(status,reason)=>{
    chunkDigRuntime={chunkX,chunkZ,yTop,yBottom,target:cells[Math.min(st.nextIndex,cells.length-1)]||null,block:null,phase:status+': '+reason,nextIndex:st.nextIndex,total:cells.length,updatedAt:Date.now()};
    st.lastRunSec=Math.round((Date.now()-runStart)/1000);
    st.lastDugThisRun=dugThisRun; st.lastSkippedThisRun=skippedThisRun;
    st.complete=st.nextIndex>=cells.length;
    chunkDigSaveState(st);
    sk.status=status; sk.reason=reason;
    sk.progress=Math.min(1,st.nextIndex/Math.max(1,cells.length));
    sk.detail=JSON.stringify({chunk:[chunkX,chunkZ],bounds,y:[yTop,yBottom],nextIndex:st.nextIndex,total:cells.length,dug:st.dug,skipped:st.skipped,dugThisRun,skippedThisRun,chestTrips:st.chestTrips,complete:st.complete,sec:st.lastRunSec,optFailures:optMetrics.failures,blocksPerMin:st.lastRunSec?Math.round(dugThisRun/st.lastRunSec*600)/10:0});
    decisionLog('chunk-dig',sk.detail+' '+reason);
  };
  chunkDigSaveState(st);
  await cleanupScaffolds(token,{limit:24,olderThanMs:0,reason:'start-no-scaffold'}).catch(e=>{throwIfCancelled(token);});
  while(st.nextIndex<cells.length&&dugThisRun<maxBlocks){
    throwIfCancelled(token);
    // Batch-skip cells that need no movement at all (air/fluid/bedrock/
    // protected/lava-adjacent) without the full per-cell overhead.
    {
      let batch=0;
      while(st.nextIndex<cells.length&&batch<256){
        const pc=cells[st.nextIndex]; const pb=bot.blockAt(new Vec3(pc.x,pc.y,pc.z));
        if(!pb) break;
        if(['air','cave_air','water','lava'].includes(pb.name)){ recordOpt('digSkip:empty'); }
        else if(pb.name==='bedrock'||['chest','trapped_chest','crafting_table','furnace'].includes(pb.name)||pb.name.endsWith('_bed')||pb.name.endsWith('_door')){ recordOpt('digSkip:protected'); recordOptFailure('hazard protected'); }
        else {
          let lavaAdj=false;
          for(const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0],[0,-1,0]]){
            if(blockName(new Vec3(pc.x+dx,pc.y+dy,pc.z+dz))==='lava'){ lavaAdj=true; break; }
          }
          if(lavaAdj&&pb.name!=='barrel'){ recordOpt('digSkip:lava'); recordOptFailure('hazard lava'); }
          else break;
        }
        st.nextIndex++; st.skipped++; skippedThisRun++; batch++;
      }
      if(batch){ if(st.nextIndex%32<batch) chunkDigSaveState(st); continue; }
    }
    if(bot.entity.position.y<=yBottom-2){ const recovered=await chunkDigFallRecovery(token,yBottom+1); if(!recovered){ fallRecoveryFailures++; apEvent("chunk-dig-fall-recovery-incomplete","y "+bot.entity.position.y.toFixed(1)+' failures '+fallRecoveryFailures+' no-scaffold water/ladder/existing terrain only'); chunkDigSaveState(st); if(fallRecoveryFailures>=3){ try{ recordException('no-scaffold-recovery-incomplete','major',{y:bot.entity.position.y,targetY:yBottom+1,chunk:[chunkX,chunkZ],nextIndex:st.nextIndex},{key:'no-scaffold-recovery',cooldownMs:3600000}); }catch(_){} finish('failed','no-scaffold recovery incomplete: water/ladder/existing terrain could not return to layer'); return; } await new Promise(r=>setTimeout(r,1000)); continue; } fallRecoveryFailures=0; }
    const cell=cells[st.nextIndex];
    const pos=new Vec3(cell.x,cell.y,cell.z);
    const block=bot.blockAt(pos);
    chunkDigRuntime={chunkX,chunkZ,yTop,yBottom,target:{...cell},block:block?.name||null,phase:'checking-target',nextIndex:st.nextIndex,total:cells.length,updatedAt:Date.now()};
    if(!block){ apEvent("chunk-dig-unloaded-cell",cell.x+","+cell.y+","+cell.z+" pos "+bot.entity.position.x.toFixed(1)+","+bot.entity.position.y.toFixed(1)+","+bot.entity.position.z.toFixed(1)); await new Promise(r=>setTimeout(r,3000)); continue; }
    if(['air','cave_air','water','lava'].includes(block.name)){ st.nextIndex++; st.skipped++; skippedThisRun++; if(st.nextIndex%32===0) chunkDigSaveState(st); continue; }
    // hazards / protected
    let hazard=null;
    for(const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0],[0,-1,0]]){
      const n=blockName(pos.offset(dx,dy,dz));
      if(n==='lava'){ hazard=n; break; }
    }
    const barrelAllowed=block.name==='barrel'&&hazard!=='lava'; if((hazard&&!barrelAllowed)||block.name==='bedrock'||['chest','trapped_chest','crafting_table','furnace'].includes(block.name)||block.name.endsWith('_bed')||block.name.endsWith('_door')){
      st.hazards=[...(st.hazards||[]),{...cell,block:block.name,hazard:hazard||'protected'}].slice(-50);
      st.nextIndex++; st.skipped++; skippedThisRun++; chunkDigSaveState(st); continue;
    }
    // hostile check: retreat to chest / stop with resume state
    const threat=nearestThreat();
    if(threat&&threat.position.distanceTo(bot.entity.position)<=6){
      const dist=threat.position.distanceTo(bot.entity.position);
      apEvent('chunk-dig-defense',threat.name+' dist '+dist.toFixed(1)+' hp '+bot.health);
      try{
        await bot.lookAt(threat.position.offset(0,1.2,0),true);
        if(dist<=4.5){ try{ bot.attack(threat); }catch(_){ try{bot.swingArm('right');}catch(__){} } }
        await new Promise(r=>setTimeout(r,650));
        clearControls();
      }catch(e){ throwIfCancelled(token); }
      if(bot.health<=10){ const r=await eatBest().catch(e=>({ok:false,error:String(e.message||e)})); if(r.ok) apEvent('chunk-dig-eat-low-hp',r.ate+' hp '+bot.health+' food '+bot.food); }
      if(bot.health<=6){
        chunkDigSaveState(st);
        finish('failed','hostile nearby and low hp: '+threat.name+' hp '+bot.health+' (resume state saved)');
        return;
      }
      continue;
    }
    // eat
    if(bot.food<=14){ const r=await eatBest().catch(e=>({ok:false,error:String(e.message||e)})); if(r.ok) apEvent('chunk-dig-eat',r.ate+' food '+bot.food); }
    // inventory full -> chest trip
    const empty=bot.inventory.emptySlotCount?bot.inventory.emptySlotCount():9;
    let forceDeposit=false;
    try{ if(fs.existsSync('force_deposit.json')){ forceDeposit=true; fs.unlinkSync('force_deposit.json'); } }catch(_){}
    if((forceDeposit||empty<=2)&&chestPos&&Date.now()>=chestTripCooldownUntil){
      if(chunkDigRuntime) Object.assign(chunkDigRuntime,{phase:'chest-trip',updatedAt:Date.now()});
      const r=await chunkDigChestTrip(chestPos,token,'inventory-full');
      st.chestTrips++; chunkDigSaveState(st);
      if(!r.ok){
        const chestFull=/chest full/i.test(String(r.error||''));
        chestTripCooldownUntil=Date.now()+(chestFull?1800000:600000);
        apEvent(chestFull?'chunk-dig-chest-full-continue':'chunk-dig-chest-failed-continue','deposit failed; continue digging with full inventory: '+r.error);
      }
    }
    // tool check / swap
    let pick=chunkDigPickaxe();
    if((!pick||pick.remaining<=10)&&chestPos){
      const r=await chunkDigChestTrip(chestPos,token,'pickaxe-swap');
      st.chestTrips++; chunkDigSaveState(st);
      pick=chunkDigPickaxe();
      if(!r.ok||!pick||pick.remaining<=10){ finish('failed','no usable pickaxe (chest swap failed)'); return; }
    }
    if(!pick){ finish('failed','no pickaxe'); return; }
    // move adjacent (stand on same layer surface, dig from side; never dig own floor)
    const center=pos.offset(0.5,0.5,0.5);
    if(bot.entity.position.y<=cell.y-2){ const recovered=await chunkDigFallRecovery(token,cell.y+1).catch(e=>{throwIfCancelled(token);return false;}); apEvent("chunk-dig-below-cell-recovery",String(recovered)+" y "+bot.entity.position.y.toFixed(1)+" target "+(cell.y+1)); }
    const horizToCell=Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5));
    if(horizToCell>8&&bot.entity.position.x>chunkX*16+15&&bot.entity.position.y>cell.y+9){
      // Bot is east of the west pit (usually in the east water column).
      // Bridging at layer height across the open east pit fails placement in
      // bubble water and skips solid cells. Go up the water elevator, walk
      // on the surface to above the west chunk, then descend on scaffold.
      if(chunkDigRuntime) Object.assign(chunkDigRuntime,{phase:'surface-route-to-cell',updatedAt:Date.now()});
      if(bot.entity.position.y<63){
        const wr=await waterVerticalMove(64,token).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
        apEvent('chunk-dig-surface-water',JSON.stringify(wr)+' y '+bot.entity.position.y.toFixed(1));
      }
      if(bot.entity.position.y>=60){
        const northWaypoints=[[-186,66,255],[-194,66,255],[-200,66,255]];
        for(const [wx,wy,wz] of northWaypoints){
          throwIfCancelled(token);
          if(bot.entity.position.x<=wx+1&&wz===255) continue;
          if(Math.hypot(bot.entity.position.x-wx,bot.entity.position.z-wz)<1.5) continue;
          try{ await gotoPos(wx,wy,wz,0.8,15000,token); }catch(e){ throwIfCancelled(token); apEvent('chunk-dig-surface-north-fail',wx+','+wy+','+wz+' '+String(e.message||e)); }
          apEvent('chunk-dig-surface-north',wx+','+wy+','+wz+' pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
          if(bot.entity.position.y<60) break;
        }
      }
      if(bot.entity.position.y>=60&&bot.entity.position.x>chunkX*16+8){
        const bridged=await chunkDigBridgeToward(token,{x:chunkX*16+8,y:Math.floor(bot.entity.position.y)-1,z:chunkZ*16}).catch(e=>{throwIfCancelled(token);return false;});
        apEvent('chunk-dig-surface-bridge',String(bridged)+' pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
      }
      const stages=[[chunkX*16+8.5,chunkZ*16-0.5]];
      for(const [stageX,stageZ] of stages){
        if(bot.entity.position.y<=cell.y+9||bot.entity.position.y<60) break;
        try{ await gotoPos(stageX,66,stageZ,1.2,30000,token); }catch(e){ throwIfCancelled(token); apEvent('chunk-dig-surface-goto-fail',String(e.message||e)); }
        clearControls();
        apEvent('chunk-dig-surface-stage','pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1)+' stage '+stageX+',66,'+stageZ);
        if(bot.entity.position.y>cell.y+9){
          let descended=await chunkDigDescendStair(token,cell.y+1,cell).catch(e=>{throwIfCancelled(token);return false;});
          apEvent('chunk-dig-surface-descend-existing-result',String(descended)+' y '+bot.entity.position.y.toFixed(1)+' target '+(cell.y+1));
          if(descended||bot.entity.position.y<=cell.y+9) break;
        }
      }
      if(bot.entity.position.y>cell.y+9){ apEvent('chunk-dig-skip','surface-descend-failed '+cell.x+','+cell.y+','+cell.z+' y '+bot.entity.position.y.toFixed(1)); st.nextIndex++; st.skipped++; skippedThisRun++; chunkDigSaveState(st); continue; }
      if(Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5))>8&&bot.entity.position.x>chunkX*16+15){
        apEvent('chunk-dig-surface-retry','cell '+cell.x+','+cell.y+','+cell.z+' pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
        await new Promise(r=>setTimeout(r,1000));
        continue;
      }
    }else if(bot.entity.position.y>cell.y+9&&horizToCell<32){
      // Above the pit near the cell (e.g. just deposited at the upper chest):
      // descend on scaffold toward the cell instead of detouring to the east
      // water column, which dropped the bot back to the pit bottom.
      if(chunkDigRuntime) Object.assign(chunkDigRuntime,{phase:'descend-to-cell',updatedAt:Date.now()});
      const wr=await waterVerticalMove(cell.y+1,token).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
      apEvent('chunk-dig-descend-water',JSON.stringify(wr)+' y '+bot.entity.position.y.toFixed(1)+' target '+(cell.y+1));
      if(bot.entity.position.y>cell.y+1){
        const descended=await chunkDigDescendStair(token,cell.y+1,cell).catch(e=>{throwIfCancelled(token);return false;});
        apEvent('chunk-dig-descend-result',String(descended)+' y '+bot.entity.position.y.toFixed(1)+' target '+(cell.y+1));
      }
    }else if(Math.abs(cell.y-bot.entity.position.y)>4){
      if(chunkDigRuntime) Object.assign(chunkDigRuntime,{phase:'water-vertical-to-cell',updatedAt:Date.now()});
      const wr=await waterVerticalMove(cell.y+1,token).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
      apEvent('chunk-dig-water-to-cell',JSON.stringify(wr));
      if(bot.entity.position.y>cell.y+1){
        let descended=await chunkDigDescendStair(token,cell.y+1,cell).catch(e=>{throwIfCancelled(token);return false;});
        apEvent('chunk-dig-descend-result',String(descended)+' y '+bot.entity.position.y.toFixed(1)+' target '+(cell.y+1));
      }
    }
    // Far from the cell at layer height (e.g. east water column): bridge across
    // the pit first instead of pathfinding stands across open air and falling.
    if(Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5))>6&&Math.abs(bot.entity.position.y-(cell.y+1))<=4){
      if(chunkDigRuntime) Object.assign(chunkDigRuntime,{phase:'existing-route-to-cell',updatedAt:Date.now()});
      const bridged=await chunkDigBridgeToward(token,cell).catch(e=>{throwIfCancelled(token);return false;});
      apEvent('chunk-dig-existing-route-to-cell',String(bridged)+' pos '+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
      if(!bridged){ if(bridgeRetryIndex!==st.nextIndex){bridgeRetryIndex=st.nextIndex;bridgeRetryCount=0;} bridgeRetryCount++; if(bridgeRetryCount>=2){ apEvent('chunk-dig-skip','existing-route-failed '+cell.x+','+cell.y+','+cell.z); st.nextIndex++; st.skipped++; skippedThisRun++; chunkDigSaveState(st); continue; } }
    }
    if(bot.entity.position.distanceTo(center)>4.2||Math.floor(bot.entity.position.x)===cell.x&&Math.floor(bot.entity.position.z)===cell.z){
      const stands=[];
      for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[2,0],[-2,0],[0,2],[0,-2],[1,1],[-1,-1],[1,-1],[-1,1],[3,0],[-3,0],[0,3],[0,-3],[2,1],[2,-1],[-2,1],[-2,-1],[1,2],[1,-2],[-1,2],[-1,-2],[2,2],[-2,-2],[2,-2],[-2,2]]){
        const fx=cell.x+dx, fz=cell.z+dz;
        for(const fy of [cell.y+1,cell.y+2]){
          const floor=bot.blockAt(new Vec3(fx,fy-1,fz));
          if(!floor||floor.boundingBox!=='block'||['water','lava'].includes(floor.name)) continue;
          if(!['air','cave_air'].includes(blockName(new Vec3(fx,fy,fz)))) continue;
          if(!['air','cave_air'].includes(blockName(new Vec3(fx,fy+1,fz)))) continue;
          stands.push({x:fx+0.5,y:fy,z:fz+0.5,dist:bot.entity.position.distanceTo(new Vec3(fx+0.5,fy,fz+0.5))});
          break;
        }
      }
      stands.sort((a,b)=>(a.dist-b.dist)||(Math.abs(a.y-(cell.y+1))-Math.abs(b.y-(cell.y+1))));
      let moved=false;
      if(!stands.length){
        // Early skip: no standable cell around the target at all.
        stuck++; st.nextIndex++; st.skipped++; skippedThisRun++; chunkDigSaveState(st);
        recordOpt('digSkip:no-stand'); recordOptFailure('unreachable no-stand');
        apEvent('chunk-dig-skip','unreachable-no-stand '+cell.x+','+cell.y+','+cell.z); continue;
      }
      for(const s2 of stands.slice(0,3)){
        throwIfCancelled(token);
        const gotoTimeout=Math.min(4500,2000+Math.round(s2.dist*300));
        try{ await gotoPos(s2.x,s2.y,s2.z,0.7,gotoTimeout,token); }catch(e){ throwIfCancelled(token); }
        if(bot.entity.position.distanceTo(center)<=4.2&&!(Math.floor(bot.entity.position.x)===cell.x&&Math.floor(bot.entity.position.z)===cell.z)){ moved=true; break; }
      }
      if(!moved){
        if(scaffoldRetryIndex!==st.nextIndex){scaffoldRetryIndex=st.nextIndex;scaffoldRetryCount=0;}
        const horizDist=Math.hypot(bot.entity.position.x-(cell.x+0.5),bot.entity.position.z-(cell.z+0.5));
        const maxRetry=horizDist>8?1:2;
        if(scaffoldRetryCount<maxRetry){
          scaffoldRetryCount++;
          let recovered=false;
          if(scaffoldRetryCount===1&&horizDist>4.2&&Math.abs(bot.entity.position.y-(cell.y+1))<=4){
            recovered=await chunkDigBridgeToward(token,cell).catch(e=>{throwIfCancelled(token);return false;});
            apEvent('chunk-dig-unreachable-existing-route',cell.x+','+cell.y+','+cell.z+' attempt '+scaffoldRetryCount+' ok='+recovered+' pos='+bot.entity.position.x.toFixed(1)+','+bot.entity.position.y.toFixed(1)+','+bot.entity.position.z.toFixed(1));
          }else if(bot.entity.position.y<cell.y+1){
            recovered=await chunkDigFallRecovery(token,cell.y+1).catch(e=>{throwIfCancelled(token);return false;});
            apEvent('chunk-dig-unreachable-water-ladder',cell.x+','+cell.y+','+cell.z+' attempt '+scaffoldRetryCount+' ok='+recovered+' y='+bot.entity.position.y.toFixed(1));
          }else if(bot.entity.position.y>cell.y+1){
            const wr=await waterVerticalMove(cell.y+1,token).catch(e=>{throwIfCancelled(token);return {ok:false,error:String(e.message||e)};});
            recovered=bot.entity.position.y<=cell.y+4;
            if(!recovered) recovered=await chunkDigDescendStair(token,cell.y+1,cell).catch(e=>{throwIfCancelled(token);return false;});
            apEvent('chunk-dig-unreachable-descend-existing',cell.x+','+cell.y+','+cell.z+' attempt '+scaffoldRetryCount+' ok='+recovered+' water='+JSON.stringify(wr)+' y='+bot.entity.position.y.toFixed(1));
          }else{
            recovered=await chunkDigBridgeToward(token,cell).catch(e=>{throwIfCancelled(token);return false;});
            apEvent('chunk-dig-unreachable-existing-route',cell.x+','+cell.y+','+cell.z+' attempt '+scaffoldRetryCount+' ok='+recovered);
          }
          if(recovered||scaffoldRetryCount<maxRetry) continue;
        }
        stuck++; st.nextIndex++; st.skipped++; skippedThisRun++; chunkDigSaveState(st); recordOpt('digSkip:unreachable'); recordOptFailure('unreachable-no-scaffold'); apEvent('chunk-dig-skip','unreachable-no-scaffold '+cell.x+','+cell.y+','+cell.z); continue;
      }
    }
    await equipToolFor(block);
    // re-check block after moving
    const block2=bot.blockAt(pos);
    if(!block2||['air','cave_air'].includes(block2.name)){ st.nextIndex++; st.skipped++; skippedThisRun++; continue; }
    try{
      await bot.lookAt(center,true);
      await safeDig(block2,token);
    }catch(e){
      throwIfCancelled(token);
      stuck++; apEvent('chunk-dig-fail',cell.x+','+cell.y+','+cell.z+' '+block2.name+' '+String(e.message||e));
      st.nextIndex++; st.skipped++; skippedThisRun++; chunkDigSaveState(st); continue;
    }
    if(['air','cave_air'].includes(blockName(pos))){ st.dug++; dugThisRun++; recordOpt('digDug'); }
    else { st.skipped++; skippedThisRun++; }
    st.nextIndex++;
    if(st.nextIndex%32===0) chunkDigSaveState(st);
    sk.progress=Math.min(1,st.nextIndex/cells.length);
    sk.detail='chunk dig '+st.nextIndex+'/'+cells.length+' dug '+st.dug+' y '+cell.y;
    // pickup drops occasionally
    if(dugThisRun%32===0) await pickupNearby(token).catch(e=>{throwIfCancelled(token);});
    if(st.nextIndex%16===0) await cleanupScaffolds(token,{limit:4,olderThanMs:0,cell:cells[st.nextIndex]||cell,reason:"periodic-no-scaffold"}).catch(e=>{throwIfCancelled(token);});
  }
  await cleanupScaffolds(token,{limit:64,olderThanMs:0,reason:"layer-end-no-scaffold"}).catch(e=>{throwIfCancelled(token);});
  await pickupNearby(token).catch(e=>{throwIfCancelled(token);});
  if(chestPos&&(bot.inventory.emptySlotCount?bot.inventory.emptySlotCount():9)<=6){
    const r=await chunkDigChestTrip(chestPos,token,'run-end-deposit');
    if(r.ok) st.chestTrips++;
  }
  finish('succeeded',st.nextIndex>=cells.length?'chunk range complete':'maxBlocks reached; resume state saved');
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
 {name:'build_house',desc:'ベッド・チェストを壊さず閉鎖空間の家を作る',params:{}},
 {name:'build_stairs',desc:'ドア南側に恒久階段を作る',params:{}},
 {name:'deposit_chest',desc:'貴重品・羊毛をチェストへ預ける',params:{items:['white_wool']}},
 {name:'plant_saplings',desc:'拠点近くに苗木を植えて木材源を作る',params:{count:4}},
 {name:'flatten_ground',desc:'余裕時の低優先整地: ドア前・階段南・帰宅経路の窪地を埋め突出自然ブロックのみ除去。家/階段/ベッド/チェスト/作業台/植林/畑は保護',params:{maxBlocks:12}},
 {name:'mine_iron',desc:'鉄を掘る',params:{count:24}},
 {name:'build_gate',desc:'ネザーゲート作成・点火',params:{}},
 {name:'enter_nether',desc:'ネザーに入ってモンスターを倒す',params:{}},
 {name:'sleep',desc:'ベッドで寝る',params:{}},
 {name:'eat',desc:'食事する',params:{}},
 {name:'goto',desc:'指定地点へ移動',params:{x:0,y:0,z:0}},
 {name:'chunk_dig',desc:'指定チャンク16x16を層ごと掘削。y範囲・最大ブロック数・チェスト保管・食事・ツルハシ交換・中断再開',params:{chunkX:0,chunkZ:0,yTop:0,yBottom:0,maxBlocks:64,chest:null,reset:false}},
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
  if(name==='chunk_dig'&&!params.autoNext){ autopilot.memory.chunkDigAuto=true; saveAutopilotState(); }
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
    else if(name==='hunt_sheep') task=add('hunt',{names:['sheep'],count:mergedParams.count||1,searchRadius:mergedParams.searchRadius||32,nearHomeOnly:mergedParams.nearHomeOnly!==false,recovery:!!mergedParams.recovery,maxDistance:mergedParams.maxDistance});
    else if(name==='hunt_food') task=add('hunt',{names:['sheep','pig','cow','chicken'],count:mergedParams.count||2,searchRadius:mergedParams.searchRadius||32,nearHomeOnly:mergedParams.nearHomeOnly!==false,recovery:!!mergedParams.recovery,maxDistance:mergedParams.maxDistance});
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
function chestInsideHouse(){ const c=autopilot.memory.chest; if(!c||!autopilot.home) return false; const plan=housePlan(); return c.x>plan.minX&&c.x<plan.maxX&&c.z>plan.minZ&&c.z<plan.maxZ&&c.y>=plan.wallMinY&&c.y<=plan.wallMaxY; }
async function ensureInteriorChest(token){
  if(chestInsideHouse()&&chestBlockExists()) return autopilot.memory.chest;
  if(!houseStatus().complete) return null;
  const planks=Object.entries(invMap()).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
  if(!itemCount('chest')&&planks>=8) await craftItem('chest',1,undefined,token);
  if(!itemCount('chest')) return null;
  const plan=housePlan();
  const spots=[{x:plan.minX+1,y:plan.wallMinY,z:plan.minZ+1},{x:plan.minX+1,y:plan.wallMinY,z:plan.maxZ-1},{x:plan.maxX-1,y:plan.wallMinY,z:plan.minZ+1}];
  for(const spot of spots){
    throwIfCancelled(token);
    if(!['air','cave_air'].includes(blockName(new Vec3(spot.x,spot.y,spot.z)))) continue;
    try{
      if(!isInsideHouse()) await gotoPos(plan.door.x+0.35,plan.door.y,plan.maxZ-1.5,0.8,20000,token);
      const r=await placeItemAt('chest',spot.x,spot.y,spot.z);
      if(r.ok&&blockName(new Vec3(spot.x,spot.y,spot.z))==='chest'){
        autopilot.memory.chest={...spot}; autopilot.memory.storage={...spot};
        autopilot.memory.chestContents=[]; autopilot.memory.chestCheckedAt=new Date(Date.now()+9*3600*1000).toISOString().replace('Z','+09:00');
        apEvent('chest-interior',spot.x+','+spot.y+','+spot.z); saveAutopilotState();
        return autopilot.memory.chest;
      }
    }catch(e){ throwIfCancelled(token); console.log('interior chest place fail',spot,String(e.message||e)); }
  }
  return null;
}
function chestBlockExists(){
  const c=autopilot.memory.chest; if(!c||!bot.entity?.position) return false;
  const b=bot.blockAt(new Vec3(c.x,c.y,c.z));
  return !!b&&['chest','trapped_chest','barrel'].includes(b.name);
}
async function ensureChestPlaced(token){
  if(chestBlockExists()) return autopilot.memory.chest;
  const planks=Object.entries(invMap()).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
  if(!itemCount('chest')&&planks>=8) await craftItem('chest',1,undefined,token);
  if(!itemCount('chest')) throw new Error('missing materials planks='+planks+' chest replacement needs 8 planks');
  const spots=[];
  if(autopilot.memory.chest) spots.push(autopilot.memory.chest);
  if(autopilot.home) for(const [dx,dz] of [[0,6],[1,6],[-1,6],[2,5],[-2,5],[0,7],[3,2],[-3,2],[2,-2],[-2,-2]]) spots.push({x:autopilot.home.x+dx,y:autopilot.home.y-1,z:autopilot.home.z+dz});
  let last=null;
  for(const spot of spots){
    throwIfCancelled(token);
    try{
      if(bot.entity.position.distanceTo(new Vec3(spot.x+0.5,spot.y,spot.z+0.5))>3.5){
        try{ await gotoPos(spot.x+0.5,spot.y,spot.z+0.5,2,8000,token); }catch(e){ throwIfCancelled(token); }
      }
      const r=await placeItemAt('chest',spot.x,spot.y,spot.z);
      if(r.ok&&blockName(new Vec3(spot.x,spot.y,spot.z))==='chest'){
        autopilot.memory.chest={x:spot.x,y:spot.y,z:spot.z}; autopilot.memory.storage={...autopilot.memory.chest};
        autopilot.memory.chestContents=[]; autopilot.memory.chestCheckedAt=new Date().toISOString();
        apEvent('chest-replaced', spot.x+','+spot.y+','+spot.z); saveAutopilotState();
        return autopilot.memory.chest;
      }
    }catch(e){ last=e; }
  }
  throw new Error('unreachable chest placement: '+String(last?.message||last||'no spot'));
}

const FOOD_ITEM_NAMES=['cooked_mutton','cooked_porkchop','cooked_beef','cooked_chicken','cooked_rabbit','bread','baked_potato','golden_carrot','carrot','apple','beetroot','sweet_berries','mutton','porkchop','beef','chicken','rabbit','cod','salmon'];
function chestContentsMap(){ const m={}; for(const i of (autopilot.memory.chestContents||[])) m[i.name]=(m[i.name]||0)+i.count; return m; }
async function openKnownChest(token){
  throwIfCancelled(token);
  if(!chestBlockExists()) return null;
  const c=autopilot.memory.chest;
  const center=new Vec3(c.x+0.5,c.y+0.5,c.z+0.5);
  const chestBlock0=bot.blockAt(new Vec3(c.x,c.y,c.z));
  if(bot.entity.position.distanceTo(center)>4.5||!chestBlock0||!bot.canSeeBlock(chestBlock0)){
    const spots=[];
    for(const dy of [-1,0,1]) for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1],[2,0],[-2,0],[0,2],[0,-2]]){
      const feet=new Vec3(c.x+dx,c.y+dy,c.z+dz);
      const floor=bot.blockAt(feet.offset(0,-1,0));
      if(!collectPassableName(blockName(feet))||!collectPassableName(blockName(feet.offset(0,1,0)))) continue;
      if(!floor||floor.boundingBox!=='block'||floor.name.endsWith('_leaves')||floor.name.endsWith('_log')) continue;
      spots.push({x:feet.x+0.5,y:feet.y,z:feet.z+0.5,dist:bot.entity.position.distanceTo(feet.offset(0.5,0,0.5))});
    }
    spots.sort((a,b)=>a.dist-b.dist);
    let approached=false,lastError=null;
    for(const spot of spots.slice(0,8)){
      throwIfCancelled(token);
      try{ await gotoPos(spot.x,spot.y,spot.z,1,15000,token); }catch(e){ throwIfCancelled(token); lastError=e; }
      const cb=bot.blockAt(new Vec3(c.x,c.y,c.z)); if(bot.entity.position.distanceTo(center)<=4.5&&cb&&bot.canSeeBlock(cb)){ approached=true; break; }
    }
    const cb2=bot.blockAt(new Vec3(c.x,c.y,c.z)); if(!approached&&(bot.entity.position.distanceTo(center)>4.5||!cb2||!bot.canSeeBlock(cb2))) throw lastError||new Error('chest approach failed: not visible/reachable');
  }
  throwIfCancelled(token);
  const block=bot.blockAt(new Vec3(c.x,c.y,c.z));
  if(!block||!['chest','trapped_chest','barrel'].includes(block.name)) return null;
  await bot.lookAt(center,true);
  return {pos:c,chest:await withTimeout(bot.openChest(block),8000,'open chest')};
}
function recordChestContents(chest,pos){
  const agg={}; for(const i of chest.containerItems()) agg[i.name]=(agg[i.name]||0)+i.count;
  const contents=Object.entries(agg).map(([name,count])=>({name,count}));
  const checkedAt=new Date(Date.now()+9*3600*1000).toISOString().replace('Z','+09:00');
  autopilot.memory={...(autopilot.memory||{}),chest:{x:pos.x,y:pos.y,z:pos.z},storage:{x:pos.x,y:pos.y,z:pos.z},chestContents:contents,chestCheckedAt:checkedAt};
  saveAutopilotState();
  return contents;
}
async function withdrawFromChest(wants,token){
  const opened=await openKnownChest(token); if(!opened) return {};
  const {pos,chest}=opened; const taken={};
  try{
    for(const [name,want] of Object.entries(wants||{})){
      let remain=want===Infinity?9999:Math.max(0,want-itemCount(name));
      if(remain<=0) continue;
      for(const item of chest.containerItems().filter(i=>i.name===name)){
        if(remain<=0) break;
        const take=Math.min(item.count,remain);
        await chest.withdraw(item.type,null,take);
        taken[name]=(taken[name]||0)+take; remain-=take; throwIfCancelled(token);
      }
    }
    recordChestContents(chest,pos);
  } finally { try{chest.close();}catch(_){} }
  if(Object.keys(taken).length) apEvent('chest-withdraw',JSON.stringify(taken));
  return taken;
}
function hasDepositableSurplus(){
  const inv=invMap(); const sum=names=>names.reduce((a,n)=>a+(inv[n]||0),0);
  if(sum(FOOD_ITEM_NAMES)>4) return true;
  if(sum(['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log'])>2) return true;
  if(sum(['oak_planks','birch_planks','spruce_planks','dark_oak_planks','jungle_planks','acacia_planks','cherry_planks','mangrove_planks'])>8) return true;
  if((inv.stick||0)>4||(inv.cobblestone||0)>16||(inv.dirt||0)>16) return true;
  return ['white_wool','gray_wool','black_wool','pink_wool','iron_ingot','iron_helmet','iron_chestplate','iron_leggings','iron_boots','shield','bucket','flint_and_steel','obsidian','diamond','emerald','gold_ingot','ominous_bottle','white_banner','bone','lead'].some(n=>(inv[n]||0)>0);
}
async function depositSurplusToChest(token,explicitItems=null){
  if(isInsideHouse()&&!chestInsideHouse()) await exitHouseIfInside(token).catch(e=>{throwIfCancelled(token);});
  const opened=await openKnownChest(token); if(!opened) return {};
  const {pos,chest}=opened; const deposited={};
  const keep={};
  const addKeep=(names,n)=>{ let left=n; for(const name of names){ const have=itemCount(name); const k=Math.min(have,left); keep[name]=k; left-=k; if(left<=0) break; } };
  if(!explicitItems){
    addKeep(FOOD_ITEM_NAMES,4);
    addKeep(['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log'],2);
    addKeep(['oak_planks','birch_planks','spruce_planks','dark_oak_planks','jungle_planks','acacia_planks','cherry_planks','mangrove_planks'],8);
    keep.stick=Math.min(itemCount('stick'),4);
    keep.cobblestone=Math.min(itemCount('cobblestone'),16);
    keep.dirt=Math.min(itemCount('dirt'),16);
    for(const name of ['wooden_pickaxe','stone_pickaxe','iron_pickaxe','stone_sword','iron_sword','stone_axe','iron_axe','furnace','crafting_table','white_bed']) keep[name]=Math.min(itemCount(name),1);
  }
  const alwaysDeposit=new Set(['white_wool','gray_wool','black_wool','pink_wool','iron_ingot','iron_helmet','iron_chestplate','iron_leggings','iron_boots','shield','bucket','flint_and_steel','obsidian','diamond','emerald','gold_ingot','ominous_bottle','white_banner','bone','lead']);
  try{
    const names=explicitItems||[...new Set(bot.inventory.items().map(i=>i.name).filter(n=>alwaysDeposit.has(n)||FOOD_ITEM_NAMES.includes(n)||n.endsWith('_log')||n.endsWith('_planks')||['stick','cobblestone','dirt'].includes(n)))];
    for(const name of names){
      let excess=itemCount(name)-(explicitItems?0:(keep[name]||0));
      if(excess<=0) continue;
      for(const item of bot.inventory.items().filter(i=>i.name===name)){
        if(excess<=0) break;
        const move=Math.min(item.count,excess);
        await chest.deposit(item.type,null,move);
        deposited[name]=(deposited[name]||0)+move; excess-=move; throwIfCancelled(token);
      }
    }
    recordChestContents(chest,pos);
  } finally { try{chest.close();}catch(_){} }
  if(Object.keys(deposited).length) apEvent('chest-deposit-surplus',JSON.stringify(deposited));
  return deposited;
}
async function retrieveWorkMaterials(token){
  const c=autopilot.memory.chest;
  if(c&&autopilot.home&&!chestInsideHouse()){
    const chestDist=Math.hypot(c.x-autopilot.home.x,c.z-autopilot.home.z);
    const hostile=nearestThreat(); const hostileDist=hostile?hostile.position.distanceTo(bot.entity.position):999;
    if(chestDist>8||c.y<autopilot.home.y-2||hostileDist<=16){
      console.log('skip dangerous chest retrieve',c,'chestHomeDist',chestDist.toFixed(1),'hostileDist',hostileDist.toFixed(1));
      return {};
    }
  }
  const wants={wooden_pickaxe:1,stone_pickaxe:1,iron_pickaxe:1,stick:4,dirt:8,cobblestone:16,furnace:1,stone_sword:1,stone_axe:1,crafting_table:1,oak_door:1,birch_door:1,spruce_door:1};
  for(const log of ['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log']) wants[log]=6;
  for(const planks of ['oak_planks','birch_planks','spruce_planks','dark_oak_planks','jungle_planks','acacia_planks','cherry_planks','mangrove_planks']) wants[planks]=20;
  try{ return await withdrawFromChest(wants,token); }
  catch(e){
    throwIfCancelled(token); console.log('chest material retrieve fail, exiting house and retrying',String(e.message||e));
    await exitHouseIfInside(token).catch(err=>{throwIfCancelled(token);});
    return withdrawFromChest(wants,token).catch(err=>{throwIfCancelled(token); console.log('chest material retrieve retry fail',String(err.message||err)); return {};});
  }
}

function housePlan(home=autopilot.home){
  const h=home||{x:-69,y:70,z:-78};
  return {minX:h.x-3,maxX:h.x+1,minZ:h.z,maxZ:h.z+4,floorY:h.y-1,wallMinY:h.y,wallMaxY:h.y+2,roofY:h.y+3,door:{x:h.x,y:h.y,z:h.z+4}};
}
function houseRequiredCells(plan=housePlan()){
  const cells=[]; const seen=new Set();
  const add=(x,y,z,kind)=>{ const k=`${x},${y},${z}`; if(seen.has(k)) return; seen.add(k); cells.push({x,y,z,kind}); };
  for(let x=plan.minX;x<=plan.maxX;x++) for(let z=plan.minZ;z<=plan.maxZ;z++) add(x,plan.floorY,z,'floor');
  for(let y=plan.wallMinY;y<=plan.wallMaxY;y++){
    for(let x=plan.minX;x<=plan.maxX;x++){ add(x,y,plan.minZ,'wall'); add(x,y,plan.maxZ,'wall'); }
    for(let z=plan.minZ;z<=plan.maxZ;z++){ add(plan.minX,y,z,'wall'); add(plan.maxX,y,z,'wall'); }
  }
  for(let x=plan.minX;x<=plan.maxX;x++) for(let z=plan.minZ;z<=plan.maxZ;z++) add(x,plan.roofY,z,'roof');
  return cells;
}
function isHouseSolid(name){
  return !!name&&!['air','cave_air','water','lava','short_grass','grass','fern','large_fern','snow','pink_petals'].includes(name)&&!name.endsWith('_leaves')&&!name.endsWith('_door')&&!name.endsWith('_bed');
}
function houseStatus(){
  const plan=housePlan(); const cells=houseRequiredCells(plan); const missing=[];
  for(const c of cells){
    if(c.x===plan.door.x&&c.z===plan.door.z&&(c.y===plan.door.y||c.y===plan.door.y+1)) continue;
    const name=blockName(new Vec3(c.x,c.y,c.z));
    if(!isHouseSolid(name)) missing.push({...c,current:name});
  }
  const doorName=blockName(new Vec3(plan.door.x,plan.door.y,plan.door.z));
  const doorOk=doorName.endsWith('_door');
  if(!doorOk) missing.push({x:plan.door.x,y:plan.door.y,z:plan.door.z,kind:'door',current:doorName});
  const total=cells.length-1; // two wall cells are replaced by one door
  const status={plan,total,missing,complete:missing.length===0,door:doorName,checkedAt:new Date().toISOString()};
  autopilot.memory.house={...plan,complete:status.complete,missing:missing.length,total,checkedAt:status.checkedAt};
  return status;
}
function houseMaterialNames(){
  return bot.inventory.items().map(i=>i.name).filter(n=>n.endsWith('_planks')||['dirt','cobblestone','stone','grass_block'].includes(n));
}
function houseMaterialCount(){
  return [...new Set(houseMaterialNames())].reduce((a,n)=>a+itemCount(n),0);
}

function isInsideHouse(){
  if(!autopilot.home||!bot.entity?.position) return false;
  const plan=housePlan(); const p=bot.entity.position;
  return p.x>=plan.minX+1&&p.x<plan.maxX&&p.z>=plan.minZ+1&&p.z<plan.maxZ&&p.y>=plan.wallMinY-0.5&&p.y<=plan.wallMaxY+0.5;
}
async function closeHouseDoor(){
  const plan=housePlan(); const db=bot.blockAt(new Vec3(plan.door.x,plan.door.y,plan.door.z));
  if(!db||!db.name.endsWith('_door')) return false;
  let open=false; try{ open=db.getProperties()?.open===true; }catch(_){}
  if(!open) return true;
  if(bot.entity.position.distanceTo(db.position.offset(0.5,0.5,0.5))>4) return false;
  try{ await bot.lookAt(db.position.offset(0.5,0.5,0.5),true); await bot.activateBlock(db); await new Promise(r=>setTimeout(r,300)); console.log('house door closed'); return true; }
  catch(e){ console.log('house door close fail',String(e.message||e)); return false; }
}
async function exitHouseIfInside(token){
  if(!isInsideHouse()) return false;
  const plan0=housePlan();
  const tod0=bot.time?bot.time.timeOfDay:0; const dayNeutralSpider=tod0>=0&&tod0<12000; const doorThreat=Object.values(bot.entities).filter(e=>e&&e.position&&HOSTILES.has(e.name)&&!(dayNeutralSpider&&['spider','cave_spider'].includes(e.name))).some(h=>Math.hypot(h.position.x-(plan0.door.x+0.35),h.position.z-(plan0.maxZ+2.5))<4&&Math.abs(h.position.y-plan0.door.y)<=2.5);
  if(doorThreat){ console.log('house exit deferred: hostile near door'); return false; }
  const plan=housePlan(); const door=plan.door;
  for(const y of [door.y,door.y+1]){
    throwIfCancelled(token);
    const pos=new Vec3(door.x,y,door.z); const b=bot.blockAt(pos);
    if(b&&isHouseSolid(b.name)&&!['chest','trapped_chest','barrel','crafting_table','furnace'].includes(b.name)&&!b.name.endsWith('_bed')){
      try{ await equipToolFor(b); await bot.lookAt(pos.offset(0.5,0.5,0.5),true); await withTimeout(bot.dig(b),10000,'dig doorway'); console.log('house doorway cleared',b.name,pos); }catch(e){ throwIfCancelled(token); console.log('house doorway clear fail',pos,String(e.message||e)); }
    }
  }
  const doorBlock=bot.blockAt(new Vec3(door.x,door.y,door.z));
  if(doorBlock&&doorBlock.name.endsWith('_door')){
    let open=false; try{ open=doorBlock.getProperties()?.open===true; }catch(_){}
    if(!open){ try{ await bot.lookAt(doorBlock.position.offset(0.5,0.5,0.5),true); await bot.activateBlock(doorBlock); await new Promise(r=>setTimeout(r,400)); console.log('house door opened'); }catch(e){ throwIfCancelled(token); console.log('house door open fail',String(e.message||e)); } }
  }
  // BFS over interior cells: furniture (bed/table/chest) makes a single
  // diagonal target wedge the bot, so walk cell centres around it.
  const passable=(x,z)=>{
    const feet=blockName(new Vec3(x,door.y,z)), head=blockName(new Vec3(x,door.y+1,z));
    const ok=n=>["air","cave_air"].includes(n)||n.endsWith("_bed")||n.endsWith("_door");
    return ok(feet)&&ok(head);
  };
  const startCell={x:Math.floor(bot.entity.position.x),z:Math.floor(bot.entity.position.z)};
  const goalCell={x:door.x,z:plan.maxZ+2};
  const queue=[startCell], prev=new Map([[startCell.x+","+startCell.z,null]]);
  while(queue.length){
    const c=queue.shift(); if(c.x===goalCell.x&&c.z===goalCell.z) break;
    for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]){
      const n={x:c.x+dx,z:c.z+dz}, k=n.x+","+n.z;
      if(prev.has(k)||n.x<plan.minX+1||n.x>=plan.maxX||n.z<plan.minZ+1||n.z>plan.maxZ+2) continue;
      if(!passable(n.x,n.z)&&!(n.x===goalCell.x&&n.z===goalCell.z)) continue;
      prev.set(k,c); queue.push(n);
    }
  }
  let stages=[];
  if(prev.has(goalCell.x+","+goalCell.z)){
    let c=goalCell; while(c){ stages.unshift({x:(c.x===door.x?door.x+0.35:c.x+0.5),y:door.y,z:c.z+0.5}); c=prev.get(c.x+","+c.z); }
  } else stages=[{x:door.x+0.35,y:door.y,z:plan.maxZ-1.5},{x:door.x+0.35,y:door.y,z:plan.maxZ+2.5}];
  console.log("house exit path",stages.map(d=>Math.floor(d.x)+","+Math.floor(d.z)).join(" -> "));
  for(const dest of stages){
    for(let i=0;i<28;i++){
      throwIfCancelled(token);
      const p=bot.entity.position;
      if(Math.hypot(p.x-dest.x,p.z-dest.z)<=0.45) break;
      directMoveToward(dest,false);
      bot.setControlState("jump",p.y<door.y+0.4&&blockName(new Vec3(Math.floor(dest.x),door.y,Math.floor(dest.z))).endsWith("_bed"));
      await new Promise(r=>setTimeout(r,200));
    }
    clearControls(); await new Promise(r=>setTimeout(r,200));
  }
  const still=isInsideHouse();
  console.log('house exit',still?'still-inside':'outside',bot.entity.position);
  if(!still) await closeHouseDoor().catch(()=>{});
  return !still;
}
async function enterHouseIfComplete(token){
  if(isInsideHouse()) return true;
  const hs0=houseStatus(); if(!hs0.complete&&!(hs0.missing.length===1&&hs0.missing[0].kind==='door')) return false;
  const plan=housePlan(); const door=plan.door;
  try{ await gotoPos(door.x+0.35,door.y,plan.maxZ+2.5,0.8,30000,token); }catch(e){ throwIfCancelled(token); console.log('house enter approach fail',String(e.message||e)); }
  const doorBlock=bot.blockAt(new Vec3(door.x,door.y,door.z));
  if(doorBlock&&doorBlock.name.endsWith('_door')){
    let open=false; try{ open=doorBlock.getProperties()?.open===true; }catch(_){}
    if(!open){ try{ await bot.lookAt(doorBlock.position.offset(0.5,0.5,0.5),true); await bot.activateBlock(doorBlock); await new Promise(r=>setTimeout(r,400)); }catch(e){ throwIfCancelled(token); } }
  }
  try{ await gotoPos(door.x+0.35,door.y,plan.maxZ-1.5,0.7,15000,token); }catch(e){ throwIfCancelled(token); console.log('house enter goto fail',String(e.message||e)); }
  if(!isInsideHouse()){
    for(const dest of [{x:door.x+0.35,y:door.y,z:plan.maxZ+1.5},{x:door.x+0.35,y:door.y,z:plan.maxZ-1.5}]){
      for(let i=0;i<24&&Math.hypot(bot.entity.position.x-dest.x,bot.entity.position.z-dest.z)>0.6;i++){ throwIfCancelled(token); directMoveToward(dest,true); bot.setControlState('jump',i%6===0); await new Promise(r=>setTimeout(r,250)); }
      clearControls(); await new Promise(r=>setTimeout(r,300));
    }
  }
  console.log('house enter',isInsideHouse()?'inside':'still-outside',bot.entity.position);
  if(isInsideHouse()) await closeHouseDoor().catch(()=>{});
  return isInsideHouse();
}
function stairsStatus(){
  const plan=housePlan();
  const cells=[]; for(const dx of [-1,0,1]){ cells.push({x:plan.door.x+dx,y:plan.door.y-2,z:plan.maxZ+2},{x:plan.door.x+dx,y:plan.door.y-3,z:plan.maxZ+3},{x:plan.door.x+dx,y:plan.door.y-4,z:plan.maxZ+4}); }
  const missing=cells.filter(c=>!isHouseSolid(blockName(new Vec3(c.x,c.y,c.z))));
  return {plan,cells,missing,complete:missing.length===0};
}
async function buildStairsSkill(sk,token){
  const ti=timeInfo();
  if(ti.night||ti.shouldHeadHome) throw new Error('deferred safety night during build_stairs');
  await withdrawFromChest({dirt:16,cobblestone:16,oak_planks:16,birch_planks:16},token).catch(e=>{throwIfCancelled(token); return {};});
  let status=stairsStatus();
  const mats=['dirt','cobblestone','oak_planks','birch_planks','spruce_planks','stone'];
  if(!mats.some(m=>itemCount(m)>0)){
    const logName=Object.keys(invMap()).find(k=>k.endsWith('_log')&&itemCount(k)>0);
    if(logName) await craftItem(logName.replace('_log','_planks'),Math.min(itemCount(logName),Math.ceil(status.missing.length/4)),undefined,token).catch(e=>{throwIfCancelled(token); console.log('stairs plank craft fail',String(e.message||e));});
  }
  let placed=0; const failures=[];
  const ordered=[...status.missing].sort((a,b)=>(a.y-b.y)||(Math.abs(a.x-status.plan.door.x)-Math.abs(b.x-status.plan.door.x))); for(const cell of ordered){
    throwIfCancelled(token);
    const mat=mats.find(m=>itemCount(m)>0);
    if(!mat){ failures.push('missing materials dirt/planks for stairs'); break; }
    const stand={x:cell.x+0.5,y:cell.y+1,z:cell.z+1.5};
    try{
      if(bot.entity.position.distanceTo(new Vec3(stand.x,stand.y,stand.z))>2.5){
        if(isInsideHouse()) await exitHouseIfInside(token);
        await gotoPos(stand.x,stand.y,stand.z,0.8,20000,token).catch(e=>{throwIfCancelled(token);});
      }
      clearControls(); try{bot.pathfinder.stop();}catch(_){}
      const r=await placeItemAt(mat,cell.x,cell.y,cell.z,'stairs');
      if(r.ok&&isHouseSolid(blockName(new Vec3(cell.x,cell.y,cell.z)))) placed++;
    }catch(e){ throwIfCancelled(token); failures.push(cell.x+','+cell.y+','+cell.z+': '+String(e.message||e)); }
  }
  status=stairsStatus();
  autopilot.memory.stairs={cells:status.cells,complete:status.complete,checkedAt:new Date().toISOString()};
  saveAutopilotState();
  sk.progress=status.complete?1:Math.max(0,1-status.missing.length/status.cells.length);
  sk.status=status.complete?'succeeded':'failed';
  sk.reason=status.complete?('door south stairs verified '+status.cells.map(c=>c.x+','+c.y+','+c.z).join(' ')):('stairs missing '+status.missing.length+'/'+status.cells.length+' placed='+placed+' failures='+failures.join(';'));
  sk.detail=JSON.stringify(status).slice(0,400);
}
async function buildHouseSkill(sk,token){
  const ti=timeInfo();
  if(ti.night||ti.shouldHeadHome||bot.health<=6||bot.food<=2) throw new Error(`deferred safety night=${ti.night} hp=${bot.health} food=${bot.food} secToNight=${ti.secToNight}`);
  if(autopilot.home&&Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z)>12){
    await gotoPos(autopilot.home.x,autopilot.home.y,autopilot.home.z,2,30000,token).catch(e=>{throwIfCancelled(token);});
  }
  await retrieveWorkMaterials(token);
  let status=houseStatus();
  const blockMissing=status.missing.filter(m=>m.kind!=='door').length;
  const doorMissing=status.missing.some(m=>m.kind==='door');
  let materials=houseMaterialCount();
  const logs=Object.entries(invMap()).filter(([k])=>k.endsWith('_log')).reduce((a,[,v])=>a+v,0);
  const needBlocks=Math.max(0,blockMissing-materials)+(doorMissing&&!Object.keys(invMap()).some(k=>k.endsWith('_door'))?6:0);
  if(needBlocks>logs*4){
    const wantLogs=Math.min(12,Math.ceil((needBlocks-logs*4)/4)+2);
    sk.detail=`gathering wood for house: missing ${status.missing.length}, need logs ${wantLogs}`;
    await handle({token:cfg.token,cmd:'collect',names:['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log'],count:wantLogs,maxDistance:24,homeMaxDistance:32,timeoutMs:90000,cancelToken:token});
    throwIfCancelled(token);
  }
  if(autopilot.home&&Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z)>12){ try{ await gotoPos(autopilot.home.x,autopilot.home.y,autopilot.home.z,2,45000,token); }catch(e){ throwIfCancelled(token); } }
  for(const log of ['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log']){
    const planks=log.replace('_log','_planks');
    while(itemCount(log)>0&&houseMaterialCount()<blockMissing+6){ throwIfCancelled(token); await craftItem(planks,1,undefined,token); }
  }
  status=houseStatus();
  if(status.missing.some(m=>m.kind==='door')&&!Object.keys(invMap()).some(k=>k.endsWith('_door'))&&houseMaterialCount()>=status.missing.filter(m=>m.kind!=='door').length+6){
    const plankName=Object.keys(invMap()).find(k=>k.endsWith('_planks')&&itemCount(k)>=6);
    if(plankName) await craftItem(plankName.replace('_planks','_door'),1,undefined,token).catch(e=>{throwIfCancelled(token); console.log('house door craft fail',String(e.message||e));});
  }
  const order={floor:0,wall:1,roof:2,door:3};
  let placed=0; const failures=[];
  for(let pass=0;pass<3;pass++){
    status=houseStatus();
    if(status.complete) break;
    const todo=[...status.missing].sort((a,b)=>(order[a.kind]-order[b.kind])||(a.y-b.y));
    let progressThisPass=0;
    for(const cell of todo){
      throwIfCancelled(token);
      const now=timeInfo();
      if(now.night||now.shouldHeadHome) throw new Error('night return deadline during build_house');
      const current=blockName(new Vec3(cell.x,cell.y,cell.z));
      if(cell.kind!=='door'&&isHouseSolid(current)) continue;
      if(cell.kind==='door'&&current.endsWith('_door')) continue;
      if(!['air','cave_air','water','short_grass','grass','fern','large_fern','snow','pink_petals'].includes(current)){
        failures.push(`${cell.kind} ${cell.x},${cell.y},${cell.z} occupied by ${current}`); continue;
      }
      let material=null;
      if(cell.kind==='door') material=Object.keys(invMap()).find(k=>k.endsWith('_door')&&itemCount(k)>0);
      else material=[...new Set(houseMaterialNames())].sort((a,b)=>itemCount(b)-itemCount(a))[0];
      if(!material){ failures.push(`missing materials for house ${cell.kind}`); break; }
      const target=new Vec3(cell.x,cell.y,cell.z);
      if(bot.entity.position.distanceTo(target.offset(0.5,0.5,0.5))>3.8){
        const standY=cell.kind==='roof'?status.plan.roofY:Math.min(cell.y,status.plan.wallMinY);
        const sx=Math.max(status.plan.minX+1,Math.min(status.plan.maxX-1,cell.x));
        const sz=Math.max(status.plan.minZ+1,Math.min(status.plan.maxZ-1,cell.z));
        try{ await gotoPos(sx+0.5,standY,sz+0.5,1,15000,token); }
        catch(e){ throwIfCancelled(token); try{ await moveAdjacentToBlock(target,token); }catch(_){ throwIfCancelled(token); } }
      }
      try{
        clearControls(); try{bot.pathfinder.stop();}catch(_){}
        await placeItemAt(material,cell.x,cell.y,cell.z,'house');
        await new Promise(r=>setTimeout(r,300));
        const after=blockName(target);
        if(cell.kind==='door'?after.endsWith('_door'):isHouseSolid(after)){ placed++; progressThisPass++; }
        else failures.push(`${cell.kind} ${cell.x},${cell.y},${cell.z} placed but now ${after}`);
      }catch(e){ throwIfCancelled(token); failures.push(`${cell.kind} ${cell.x},${cell.y},${cell.z}: ${String(e.message||e)}`); }
      const st=houseStatus(); sk.progress=Math.max(0,Math.min(1,1-st.missing.length/Math.max(1,st.total))); sk.detail=`house missing ${st.missing.length}/${st.total}, placed ${placed}`;
    }
    if(!progressThisPass) break;
  }
  await exitHouseIfInside(token).catch(e=>{throwIfCancelled(token);});
  status=houseStatus(); saveAutopilotState();
  sk.progress=status.complete?1:Math.max(0,Math.min(1,1-status.missing.length/Math.max(1,status.total)));
  sk.status=status.complete?'succeeded':'failed';
  sk.reason=status.complete?`closed house verified missing 0/${status.total}`:`placement failed house missing ${status.missing.length}/${status.total} placed=${placed} failures=${failures.slice(-5).join(';')}`;
  sk.detail=JSON.stringify({house:status.plan,missing:status.missing.slice(0,20),placed}).slice(0,500);
}
async function executeSkillAsync(sk){
  const p=sk.params||{}; const token=sk.cancelToken;
  autopilot.manualBusy++; sk.manualBusyReleased=false;
  try{
    throwIfCancelled(token);
    if(['gather_wood','gather_stone','mine_iron','make_bed'].includes(sk.name)) await exitHouseIfInside(token);
    if(sk.name==='gather_wood'){
      const want=p.count||8; const r=await handle({token:cfg.token,cmd:'collect',names:['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log'],count:want,maxDistance:Math.min(p.maxDistance||24,24),homeMaxDistance:Math.min(p.homeMaxDistance||24,24),timeoutMs:Math.min(90000,sk.timeoutMs||90000),cancelToken:token});
      throwIfCancelled(token); sk.progress=Math.min(1,(r.got||0)/Math.max(1,want)); sk.status=(r.got>=want)?'succeeded':'failed'; sk.reason=(r.got>=want)?`got ${r.got}/${want}`:`unreachable or insufficient wood got ${r.got||0}/${want} ${(r.errors||[]).join(';')}`;
    } else if(sk.name==='gather_stone'){
      await retrieveWorkMaterials(token);
      if(!itemCount('wooden_pickaxe')&&!itemCount('stone_pickaxe')&&!itemCount('iron_pickaxe')){ sk.status='failed'; sk.reason='missing materials planks=0 wooden_pickaxe required before stone'; sk.progress=0; }
      else { const want=p.count||24; const r=await handle({token:cfg.token,cmd:'collect',names:['stone','cobblestone'],count:want,maxDistance:p.maxDistance||48,timeoutMs:Math.min(120000,sk.timeoutMs||120000),cancelToken:token});
      throwIfCancelled(token); sk.progress=Math.min(1,(r.got||0)/Math.max(1,want)); sk.status=(r.got>=want)?'succeeded':'failed'; sk.reason=(r.got>=want)?`got ${r.got}/${want}`:`unreachable or insufficient stone got ${r.got||0}/${want} ${(r.errors||[]).join(';')}`;
      }
    } else if(sk.name==='mine_iron'){
      const want=p.count||12; const r=await handle({token:cfg.token,cmd:'collect',names:['iron_ore','deepslate_iron_ore'],count:want,maxDistance:p.maxDistance||24,timeoutMs:Math.min(90000,sk.timeoutMs||90000),cancelToken:token});
      throwIfCancelled(token); sk.progress=r.got?Math.min(1,r.got/want):0; sk.status=r.got?'succeeded':'failed'; sk.reason=r.got?`got ${r.got}`:'no iron ore reachable';
    } else if(sk.name==='craft_tools'){
      const cti=timeInfo(); const chd=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):0;
      if(cti.night||cti.shouldHeadHome||bot.health<=6||bot.food<2||chd>48||cti.secToNight<=90){
        sk.status='failed'; sk.reason=`deferred safety night=${cti.night} homeDist=${Math.round(chd)} hp=${bot.health} food=${bot.food} secToNight=${cti.secToNight}`;
      } else {
        if(chd>12&&autopilot.home){ try{ await gotoPos(autopilot.home.x,autopilot.home.y,autopilot.home.z,2,30000,token); }catch(e){ throwIfCancelled(token); } }
        await retrieveWorkMaterials(token);
        const plankTotal=()=>Object.entries(invMap()).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
        const logTotal=()=>Object.entries(invMap()).filter(([k])=>k.endsWith('_log')).reduce((a,[,v])=>a+v,0);
        if(plankTotal()+logTotal()*4<17){
          throwIfCancelled(token);
          await handle({token:cfg.token,cmd:'collect',names:['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log'],count:6,maxDistance:24,homeMaxDistance:32,timeoutMs:60000,cancelToken:token});
        }
        await enterHouseIfComplete(token).catch(e=>{throwIfCancelled(token); console.log('craft enter house fail',String(e.message||e));});
        for(const log of ['oak_log','birch_log','spruce_log','dark_oak_log','jungle_log','acacia_log','cherry_log','mangrove_log']){
          throwIfCancelled(token); const planks=log.replace('_log','_planks');
          while(plankTotal()<20&&itemCount(log)>0) await craftItem(planks,1,undefined,token);
        }
        throwIfCancelled(token); while(itemCount('stick')<8&&plankTotal()>=2) await craftItem('stick',1,undefined,token);
        throwIfCancelled(token); if(!itemCount('wooden_pickaxe')&&!itemCount('stone_pickaxe')) await craftItem('wooden_pickaxe',1,undefined,token).catch(e=>{throwIfCancelled(token); console.log('craft_tools item fail wooden_pickaxe',String(e.message||e));});
        throwIfCancelled(token); try{ await ensureInteriorChest(token); }catch(e){ throwIfCancelled(token); console.log('interior chest fail',String(e.message||e)); }
        throwIfCancelled(token); try{ if(!itemCount('chest')&&!chestBlockExists()) await craftItem('chest',1,undefined,token); }catch(e){ throwIfCancelled(token); console.log('craft_tools item fail chest',String(e.message||e)); }
        throwIfCancelled(token); if(!chestBlockExists()) await ensureChestPlaced(token).catch(e=>{throwIfCancelled(token); console.log('chest replace fail',String(e.message||e));});
        if(chestInsideHouse()) await depositSurplusToChest(token).catch(e=>{throwIfCancelled(token); console.log('craft surplus deposit fail',String(e.message||e));});
        if(isInsideHouse()) await exitHouseIfInside(token).catch(e=>{throwIfCancelled(token);});
        for(let round=0;round<3&&itemCount('cobblestone')<16;round++){
          throwIfCancelled(token);
          const beforeCobble=itemCount('cobblestone');
          await handle({token:cfg.token,cmd:'collect',names:['stone','cobblestone'],count:16-beforeCobble,maxDistance:16,homeMaxDistance:24,timeoutMs:90000,cancelToken:token});
          if(itemCount('cobblestone')<=beforeCobble) break;
        }
        await enterHouseIfComplete(token).catch(e=>{throwIfCancelled(token); console.log('stone craft enter house fail',String(e.message||e));});
        throwIfCancelled(token); while(itemCount('stick')<8&&plankTotal()>=2) await craftItem('stick',1,undefined,token);
        for(const item of ['stone_pickaxe','furnace','stone_axe','stone_sword']){
          throwIfCancelled(token); try{ if(!itemCount(item)) await craftItem(item,1,undefined,token); }catch(e){ throwIfCancelled(token); console.log('craft_tools item fail',item,String(e.message||e)); }
        }
        throwIfCancelled(token);
        const toolsReady=!!(itemCount('stone_pickaxe')&&itemCount('stone_sword')&&itemCount('stone_axe')&&(itemCount('furnace')||bot.findBlock({matching:b=>b.name==='furnace',maxDistance:16}))&&chestBlockExists());
        if(chestInsideHouse()&&(toolsReady||itemCount('stone_pickaxe')||itemCount('stone_sword')||itemCount('stone_axe')||itemCount('furnace'))) await depositSurplusToChest(token,['stone_pickaxe','stone_sword','stone_axe','furnace','wooden_pickaxe','oak_log','birch_log','oak_planks','birch_planks','stick','cobblestone']).catch(e=>{throwIfCancelled(token); console.log('valuable deposit fail',String(e.message||e));});
        sk.status=toolsReady?'succeeded':'failed';
        sk.reason=sk.status==='succeeded'?'stone pickaxe/sword/axe and furnace ready':'missing materials cobble='+itemCount('cobblestone')+' planks='+Object.entries(invMap()).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0)+' pickaxe='+itemCount('stone_pickaxe')+' sword='+itemCount('stone_sword')+' axe='+itemCount('stone_axe')+' furnace='+itemCount('furnace')+' chestPlaced='+chestBlockExists();
        sk.progress=sk.status==='succeeded'?1:0;
      }
    } else if(sk.name==='make_bed'){
      if(itemCount('white_wool')<3){ sk.status='failed'; sk.reason=`need 3 white_wool, have ${itemCount('white_wool')}`; }
      else { await craftItem('white_bed',1,undefined,token); throwIfCancelled(token); sk.status=itemCount('white_bed')?'succeeded':'failed'; sk.reason=sk.status==='succeeded'?'bed crafted':'missing materials craft failed'; sk.progress=sk.status==='succeeded'?1:0; }
    } else if(sk.name==='plant_saplings'){
      if(itemCount('oak_sapling')<4) await withdrawFromChest({oak_sapling:4},token).catch(e=>{throwIfCancelled(token); return {};});
      if(!itemCount('oak_sapling')){ sk.status='failed'; sk.reason='missing materials oak_sapling=0'; }
      else {
        await exitHouseIfInside(token).catch(e=>{throwIfCancelled(token);});
        const plan=housePlan(); let planted=0; const spots=[];
        for(let x=plan.minX-2;x<=plan.maxX+6;x++) for(let z=plan.maxZ+3;z<=plan.maxZ+10;z++){
          if(Math.abs(x-plan.door.x)<=1&&z<=plan.maxZ+4) continue;
          for(const gy of [plan.floorY,plan.floorY-1,plan.floorY+1]){
            const ground=blockName(new Vec3(x,gy,z)); const above=blockName(new Vec3(x,gy+1,z));
            if(!['grass_block','dirt'].includes(ground)||!['air','cave_air','short_grass','grass'].includes(above)) continue;
            let clear=true; for(let dy=2;dy<=5;dy++) if(!['air','cave_air'].includes(blockName(new Vec3(x,gy+dy,z)))) clear=false;
            if(clear) spots.push({x,y:gy+1,z,dist:Math.hypot(x-plan.door.x,z-plan.door.z)});
            break;
          }
        }
        spots.sort((a,b)=>a.dist-b.dist);
        const chosen=[];
        for(const spot of spots){ if(chosen.some(c=>Math.hypot(c.x-spot.x,c.z-spot.z)<4)) continue; chosen.push(spot); if(chosen.length>=(p.count||4)) break; }
        for(const spot of chosen){
          throwIfCancelled(token); if(!itemCount('oak_sapling')) break;
          try{
            if(bot.entity.position.distanceTo(new Vec3(spot.x+0.5,spot.y,spot.z+0.5))>3.5) await gotoPos(spot.x+0.5,spot.y,spot.z+0.5,2,15000,token);
            const r=await placeItemAt('oak_sapling',spot.x,spot.y,spot.z);
            if(r.ok&&blockName(new Vec3(spot.x,spot.y,spot.z))==='oak_sapling'){ planted++; autopilot.memory.saplings=[...(autopilot.memory.saplings||[]),{...spot,t:Date.now()}].slice(-16); }
          }catch(e){ throwIfCancelled(token); console.log('plant sapling fail',spot,String(e.message||e)); }
        }
        saveAutopilotState();
        sk.status=planted?'succeeded':'failed'; sk.progress=planted?1:0; sk.reason=planted?('planted '+planted+' oak saplings near home'):'no reachable planting spot';
      }
    } else if(sk.name==='flatten_ground'){
      const r=await flattenGround(p,token);
      sk.status=r.ok?'succeeded':'failed'; sk.progress=r.ok?1:0;
      sk.reason=r.ok?(`flattened filled=${r.filledCount} removed=${r.removedCount} range x${r.range.minX}..${r.range.maxX} z${r.range.minZ}..${r.range.maxZ}`):(r.reason||'flatten no change');
      sk.detail=JSON.stringify({filled:r.filled,removed:r.removed,skipped:(r.skipped||[]).slice(0,10)});
    } else if(sk.name==='deposit_chest'){
      let c=autopilot.memory.chest;
      if(!chestBlockExists()) c=await ensureChestPlaced(token);
      if(!c){ sk.status='failed'; sk.reason='missing materials planks=0 chest replacement unavailable'; }
      else {
        let deposited;
        try{ deposited=await depositSurplusToChest(token,p.surplus?null:(p.items||null)); }
        catch(e){
          throwIfCancelled(token);
          console.log('deposit known chest failed, placing reachable chest',String(e.message||e));
          const planks=Object.entries(invMap()).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0);
          if(!itemCount('chest')&&planks>=8) await craftItem('chest',1,undefined,token);
          if(!itemCount('chest')) throw e;
          const base=bot.entity.position.floored(); let placed=null;
          const spots=[];
          if(autopilot.home) spots.push({x:autopilot.home.x,y:autopilot.home.y-1,z:autopilot.home.z+6},{x:autopilot.home.x+1,y:autopilot.home.y-1,z:autopilot.home.z+6});
          for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,1],[2,0],[0,2]]) spots.push({x:base.x+dx,y:base.y,z:base.z+dz});
          for(const spot of spots){
            throwIfCancelled(token);
            if(!['air','cave_air','short_grass','fern','snow'].includes(blockName(new Vec3(spot.x,spot.y,spot.z)))) continue;
            try{
              if(bot.entity.position.distanceTo(new Vec3(spot.x+0.5,spot.y,spot.z+0.5))>3.5) await gotoPos(spot.x+0.5,spot.y,spot.z+0.5,2,10000,token);
              const r=await placeItemAt('chest',spot.x,spot.y,spot.z);
              if(r.ok&&blockName(new Vec3(spot.x,spot.y,spot.z))==='chest'){ placed=spot; break; }
            }catch(err){ throwIfCancelled(token); console.log('reachable chest place fail',spot,String(err.message||err)); }
          }
          if(!placed) throw e;
          autopilot.memory.chest=placed; autopilot.memory.storage={...placed}; saveAutopilotState();
          deposited=await depositSurplusToChest(token,p.surplus?null:(p.items||null));
        }
        throwIfCancelled(token); sk.status='succeeded'; sk.progress=1; sk.reason='deposited surplus'; sk.detail=JSON.stringify(deposited).slice(0,200);
      }
    } else if(sk.name==='chunk_dig'){
      await chunkDigSkill(sk,token);
    } else if(sk.name==='build_stairs'){
      await buildStairsSkill(sk,token);
    } else if(sk.name==='build_house'){
      await buildHouseSkill(sk,token);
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
  if(sk.name==='chunk_dig'){ autopilot.memory.chunkDigAuto=false; saveAutopilotState(); }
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
    const criticalFoodItems=FOOD_ITEM_NAMES.reduce((a,n)=>a+itemCount(n),0);
    const criticalDepositNeeded=bot.health<=4&&bot.food<=2&&criticalFoodItems===0;
    if((runningSkill||runningTask||autopilot.manualBusy>0)&&!criticalDepositNeeded) return;
    if(autopilot.goal&&autopilot.goal.type!=='idle'&&!criticalDepositNeeded) return;
    if(bot.health<=4&&bot.food<=2&&criticalFoodItems===0){
      const invNames=[...new Set(bot.inventory.items().map(i=>i.name))];
      if(invNames.length&&chestBlockExists()&&Date.now()-(autoCurriculumState.lastCriticalDepositAt||0)>60000){ autoCurriculumState.lastCriticalDepositAt=Date.now();
        autoCurriculumState.lastStartAt=Date.now();
        console.log('auto-curriculum critical: deposit all before intentional respawn',invNames);
        const r=runSkill('deposit_chest',{items:invNames,force:true});
        if(!r.ok) console.log('critical deposit deferred',r.error||'');
        return;
      }
      if(!invNames.length&&Date.now()-(autoCurriculumState.lastIntentionalRespawnAt||0)>300000){
        autoCurriculumState.lastIntentionalRespawnAt=Date.now(); autoCurriculumState.lastStartAt=Date.now();
        console.log('auto-curriculum critical: inventory secured, intentional respawn');
        handle({token:cfg.token,cmd:'intentionalRespawn'}).then(r=>console.log('intentional respawn result',JSON.stringify(r))).catch(e=>console.log('intentional respawn fail',String(e.message||e)));
        return;
      }
    }
    if(Date.now()-autoCurriculumState.lastStartAt<15000) return;
    const invNow=invMap(); const planksNow=Object.entries(invNow).filter(([k])=>k.endsWith('_planks')).reduce((a,[,v])=>a+v,0); const logsNow=Object.entries(invNow).filter(([k])=>k.endsWith('_log')).reduce((a,[,v])=>a+v,0);
    const craftRetry=ensureRetryState().cooldowns?.craft_tools;
    if(craftRetry?.class==='material'&&/planks=0/.test(craftRetry.reason||'')&&planksNow+logsNow*4>=9){ delete ensureRetryState().cooldowns.craft_tools; saveAutopilotState(); console.log('auto-curriculum cleared craft_tools material cooldown: wood ready'); }
    const cur=curriculum();
    const todNow=bot.time?bot.time.timeOfDay:0;
    const earlyMorning=(todNow>=23000||todNow<1000);
    const safetyOnly=!!cur.safetyOnly||autopilot.emergency?.active||returnInProgress()||earlyMorning;
    const recoveryOnly=!!cur.recoveryAllowed&&(bot.health<=10||bot.food<=8);
    const allowed=safetyOnly?new Set(['go_home','sleep','eat','deposit_chest']):
      recoveryOnly?new Set(['hunt_food','eat','sleep','go_home','gather_wood','gather_stone','craft_tools','build_house','build_stairs']):
      new Set(['go_home','hunt_sheep','hunt_food','gather_wood','gather_stone','craft_tools','make_bed','build_house','build_stairs','deposit_chest','plant_saplings','flatten_ground','mine_iron','build_gate','sleep','eat']);
    let chosen=null;
    const ready=(cur.next||[]).filter(proposal=>{
      if(!allowed.has(proposal.skill)) return false;
      const retry=retryInfo(proposal.skill);
      if(!retry?.active) return true;
      return proposal.skill==='hunt_food'&&proposal.params?.criticalRecovery&&['critical','timeout','unreachable'].includes(retry.class)&&bot.food<=4&&bot.health>6&&!timeInfo().night;
    });
    const hasAnyPickaxe=itemCount('wooden_pickaxe')||itemCount('stone_pickaxe')||itemCount('iron_pickaxe');
    chosen=ready.find(proposal=>proposal.skill==='hunt_food'&&proposal.params?.criticalRecovery)||(bot.food>6&&houseStatus().missing.length<=6?ready.find(proposal=>proposal.skill==='build_house'):null)||(bot.food>6&&houseStatus().missing.length>0&&houseStatus().missing.length<=6?ready.find(proposal=>proposal.skill==='gather_wood'):null)||(bot.food>2?ready.find(proposal=>proposal.skill==='build_stairs'):null)||(!hasAnyPickaxe?ready.find(proposal=>proposal.skill==='gather_wood'):null)||(!hasAnyPickaxe?ready.find(proposal=>proposal.skill==='craft_tools'):null)||(bot.health>14&&bot.food>10?ready.find(proposal=>proposal.skill==='flatten_ground'):null)||(bot.food>12&&!itemCount('stone_pickaxe')?ready.find(proposal=>proposal.skill==='craft_tools'):null)||(bot.food>6&&!hasAnyPickaxe&&planksNow+logsNow*4>=9?ready.find(proposal=>proposal.skill==='craft_tools'):null)||(bot.food<=12?ready.find(proposal=>proposal.skill==='hunt_food'):null)||ready.find(proposal=>proposal.skill==='build_house')||(!hasAnyPickaxe?ready.find(proposal=>proposal.skill==='craft_tools'):null)||ready.find(proposal=>proposal.skill==='craft_tools')||ready.find(proposal=>proposal.skill==='gather_wood')||ready[0]||null;
    if(chosen?.skill==='hunt_food'&&chosen.params?.criticalRecovery&&['critical','timeout','unreachable'].includes(retryInfo('hunt_food')?.class)) chosen={...chosen,params:{...chosen.params,force:true}};
    for(const proposal of chosen?[]:(cur.next||[])){
      if(!allowed.has(proposal.skill)) continue;
      const retry=retryInfo(proposal.skill);
      if(retry?.active){
        const fallback=retry.fallbackAction;
        if(fallback==='go_home'&&!safetyOnly&&autopilot.home&&Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z)<=11&&timeInfo().secToNight>120) continue;
        if(fallback==='sleep'&&!timeInfo().night) continue;
        if(fallback&&allowed.has(fallback)&&!retryInfo(fallback)?.active){
          let fb=fallback;
          const woodEquivNow=planksNow+logsNow*4;
          if(fb==='gather_wood'&&woodEquivNow>=17&&allowed.has('craft_tools')&&!retryInfo('craft_tools')?.active) fb='craft_tools';
          chosen={skill:fb,reason:`fallback for ${proposal.skill} retry class=${retry.class}`,params:fb==='hunt_food'?{count:1,searchRadius:24,nearHomeOnly:true,recovery:recoveryOnly}:fb.startsWith('gather_')?{count:4,maxDistance:24,nearHomeOnly:true}:fb==='craft_tools'?{nearHomeOnly:true,recovery:true,force:true}:{}};
          break;
        }
        continue;
      }
      chosen=proposal; break;
    }
    if(!chosen){
      const hd=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):999;
      if(safetyOnly&&autopilot.home&&hd>3.5) forceReturnHome(timeInfo().night?'night-return':'safety-return');
      else if(safetyOnly&&autopilot.home&&timeInfo().night) chosen={skill:'sleep',reason:'at home at night: sleep instead of idle',params:{}};
      else if(safetyOnly&&autopilot.home){ autoCurriculumState.lastStartAt=Date.now(); return; }
      else if(!earlyMorning&&!timeInfo().night&&timeInfo().secToNight>240&&bot.health>6&&bot.food>6){
        // Do not idle for a long retry cooldown: do useful near-home work instead.
        for(const fb of ['gather_wood',...((bot.health>12&&bot.food>8)?['hunt_food']:[]),...((itemCount('wooden_pickaxe')||itemCount('stone_pickaxe')||itemCount('iron_pickaxe')||(autopilot.memory.chestContents||[]).some(i=>i.name.endsWith('_pickaxe')))?['gather_stone']:[]),...((itemCount('oak_sapling')||(autopilot.memory.chestContents||[]).some(i=>i.name==='oak_sapling'))?['plant_saplings']:[]),...((chestBlockExists()&&hasDepositableSurplus())?['deposit_chest']:[])]){
          if(allowed.has(fb)&&!retryInfo(fb)?.active){
            chosen={skill:fb,reason:'idle fallback while primary skill is in retry cooldown',params:fb.startsWith('gather_')?{count:6,maxDistance:32,nearHomeOnly:true}:fb==='hunt_food'?{count:2,searchRadius:16,nearHomeOnly:true,maxDistance:16}:{}};
            break;
          }
        }
      }
      if(!chosen) return;
    }
    if(chosen.skill==='sleep'&&!timeInfo().night){
      const hd=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):999;
      if(hd<=3.5){ autoCurriculumState.lastStartAt=Date.now(); return; }
      chosen={skill:'go_home',reason:'evening: return home and wait for night',params:{}};
    }
    const chosenHomeDist=autopilot.home&&bot.entity?Math.hypot(bot.entity.position.x-autopilot.home.x,bot.entity.position.z-autopilot.home.z):999;
    if(chosen.skill==='go_home'&&(isInsideHouse()||chosenHomeDist<=4.5)&&!timeInfo().night){
      let fallback=null;
      const criticalHunt=(cur.next||[]).find(proposal=>proposal.skill==='hunt_food'&&proposal.params?.criticalRecovery);
      if(criticalHunt&&(!retryInfo('hunt_food')?.active||retryInfo('hunt_food')?.class==='critical')) fallback={...criticalHunt,params:{...criticalHunt.params,force:retryInfo('hunt_food')?.class==='critical'}};
      else if(!earlyMorning&&!safetyOnly&&timeInfo().secToNight>240&&bot.health>6&&bot.food>6){
        for(const fb of ['gather_wood',...((bot.health>12&&bot.food>8)?['hunt_food']:[]),...((itemCount('wooden_pickaxe')||itemCount('stone_pickaxe')||itemCount('iron_pickaxe')||(autopilot.memory.chestContents||[]).some(i=>i.name.endsWith('_pickaxe')))?['gather_stone']:[]),...((itemCount('oak_sapling')||(autopilot.memory.chestContents||[]).some(i=>i.name==='oak_sapling'))?['plant_saplings']:[]),...((chestBlockExists()&&hasDepositableSurplus())?['deposit_chest']:[])]){
          if(allowed.has(fb)&&!retryInfo(fb)?.active){ fallback={skill:fb,reason:'at-home idle fallback instead of waiting out retry cooldown',params:fb.startsWith('gather_')?{count:6,maxDistance:32,nearHomeOnly:true}:fb==='hunt_food'?{count:2,searchRadius:16,nearHomeOnly:true,maxDistance:16}:{}}; break; }
        }
      }
      if(!fallback){ autoCurriculumState.lastStartAt=Date.now(); return; }
      chosen=fallback;
    }
    autoCurriculumState.lastStartAt=Date.now(); autoCurriculumState.lastSkill=chosen.skill;
    console.log('auto-curriculum start',chosen.skill,chosen.reason,'params',JSON.stringify(chosen.params||{}));
    const result=runSkill(chosen.skill,chosen.params||{});
    if(!result.ok) console.log('auto-curriculum deferred',chosen.skill,result.error||'',result.fallbackAction||'');
  }catch(e){ console.log('auto-curriculum fail',String(e.message||e)); }
}
setInterval(autoCurriculumTick,5000);
// Open-pit / chunk digging: resume the current 4-layer range after restart,
// and automatically start the next range below when one range completes.
// Manual cancelSkill disables this until chunk_dig is started manually again.
let chunkDigAutoLastStartAt=0;
function chunkDigAutoTick(){
  try{
    if(!cfg.chunkDig||!cfg.idleOnly||!bot.entity?.position||bot.health===undefined||bot.health<=0) return;
    if(autopilot.memory?.chunkDigAuto===false) return;
    if(Date.now()-chunkDigAutoLastStartAt<15000) return;
    if(autopilot.skills.some(x=>x.status==="running")||autopilot.tasks.some(t=>t.status==="running")||autopilot.manualBusy>0) return;
    const last=[...autopilot.skills].reverse().find(x=>x.name==="chunk_dig");
    if(last&&last.status==="failed"&&Date.now()-(last.endedAt||last.updatedAt||0)<(/chest full/i.test(String(last.reason||''))?300000:60000)) return;
    const st=chunkDigLoadState();
    if(!st||st.chunkX===undefined||st.chunkZ===undefined||st.yTop===undefined||st.yBottom===undefined) return;
    const total=st.bounds?(Math.abs(st.bounds.xMax-st.bounds.xMin)+1)*(Math.abs(st.bounds.zMax-st.bounds.zMin)+1)*(st.yTop-st.yBottom+1):16*16*(st.yTop-st.yBottom+1);
    let yTop=st.yTop,yBottom=st.yBottom,reset=false;
    if(st.complete||st.nextIndex>=total){
      if(yBottom<=-64) return;
      yTop=yBottom-1; yBottom=Math.max(-64,yTop-3); reset=true;
    }
    chunkDigAutoLastStartAt=Date.now();
    apEvent("chunk-dig-auto-next","chunk "+st.chunkX+","+st.chunkZ+" y "+yTop+".."+yBottom+" reset="+reset+" prevComplete="+!!st.complete+" prevIndex="+st.nextIndex+"/"+total);
    const r=runSkill("chunk_dig",{chunkX:st.chunkX,chunkZ:st.chunkZ,bounds:st.bounds||null,yTop,yBottom,maxBlocks:10000,chest:(autopilot.memory?.chunkDigNoChest||fs.existsSync('no_chest.flag'))?null:[{x:-200,y:68,z:258},{x:-192,y:68,z:259},{x:-192,y:68,z:257}],reset,force:true,timeoutMs:900000,autoNext:true});
    if(!r.ok) apEvent("chunk-dig-auto-next-deferred",String(r.error||"unknown"));
  }catch(e){ console.log("chunk-dig auto-next fail",String(e.message||e)); }
}
setInterval(chunkDigAutoTick,5000);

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


function collectPassableName(name){ return ['air','cave_air','short_grass','fern','large_fern','snow','pink_petals'].includes(name); }
function collectApproachPositions(pos,allowLeaves=false){
  const out=[];
  for(const dy of [-3,-2,-1,0,1,2]) for(let dx=-2;dx<=2;dx++) for(let dz=-2;dz<=2;dz++){
    if(!dx&&!dz) continue;
    const feet=pos.offset(dx,dy,dz), head=feet.offset(0,1,0), floor=feet.offset(0,-1,0);
    const fb=bot.blockAt(floor);
    const pass=n=>collectPassableName(n)||(allowLeaves&&n.endsWith('_leaves')); if(!pass(blockName(feet))||!pass(blockName(head))) continue;
    if(!fb||fb.boundingBox!=='block'||(!allowLeaves&&fb.name.endsWith('_leaves'))||fb.name.endsWith('_log')||['lava','water'].includes(fb.name)) continue;
    const center=pos.offset(0.5,0.5,0.5), stand=feet.offset(0.5,0,0.5);
    if(stand.distanceTo(center)>4.4) continue;
    out.push({x:feet.x+0.5,y:feet.y,z:feet.z+0.5,dist:bot.entity.position.distanceTo(stand)});
  }
  return out.sort((a,b)=>a.dist-b.dist);
}
async function handle(req) {
  if (cfg.token && req.token !== cfg.token) throw new Error('bad token');
  if(cfg.idleOnly){
    const allowed=new Set(['observe','perception','lidar','plan','say','find','autopilot','listSkills','skillStatus','commanderSummary','curriculum','skillLibrary','listTasks','stop','clearGoal','setGoal','quit',...(cfg.idleEat?['eatBest']:[]),...(cfg.idlePoppy?['idlePoppy']:[]),...(cfg.idleSleep?['idleSleep']:[]),...(cfg.chunkDig?['runSkill','cancelSkill','dig','goto','control','chest','block','place','climbOutDeposit','setMemory']:[]),'chatParse','interventionStatus','executionStatus','executionSelfTest','optMetrics']);
    if(!allowed.has(req.cmd)) throw new Error('idle-only mode: command not allowed: '+req.cmd);
    if(req.cmd==='setGoal' && !['idle','goto'].includes(req.type||'idle')) throw new Error('idle-only mode: only idle/goto goals allowed');
    if(req.cmd==='runSkill' && !(cfg.chunkDig&&req.skill==='chunk_dig')) throw new Error('idle-only mode: only chunk_dig skill allowed');
  }
  switch (req.cmd) {
    case 'escape': { const start=bot.entity.position.clone(); discardAllExecutions('escape-command',{scheduleRetry:false}); autopilot.manualBusy=0; try{bot.pathfinder.stop();}catch(_){} clearControls(); await clearHeadObstacles('escape').catch(()=>[]); const angles=[0,Math.PI/2,Math.PI,3*Math.PI/2,Math.PI/4,3*Math.PI/4,5*Math.PI/4,7*Math.PI/4]; let best=null; for(const a of angles){ const tx=start.x+Math.cos(a)*14,tz=start.z+Math.sin(a)*14; const plan=planAStar({x:tx,y:start.y,z:tz}); const score=plan&&plan.waypoints?plan.waypoints.length:999; if(!best||score<best.score) best={a,tx,tz,score}; } const dest=clampHomeTarget({x:best.tx,y:start.y,z:best.tz}); autopilot.blacklist.push({x:Math.floor(start.x),z:Math.floor(start.z),until:Date.now()+180000,reason:'escape'}); recordFailure('stuck','escape-command'); autopilot.exploreTarget=dest; autopilot.exploreUntil=Date.now()+20000; const task=addTask('goto',{x:dest.x,y:dest.y,z:dest.z,range:2},90,120000,{skillName:'goto',force:true}); autopilot.pathKey=''; directMoveToward(dest,true); return {ok:true,start:{x:start.x,y:start.y,z:start.z},dest,planScore:best.score,task}; }
    case 'observe': return observation();
    case 'perception': return perceptionSnapshot();
    case 'block': { const pos=new Vec3(req.x,req.y,req.z); const b=bot.blockAt(pos); return {x:req.x,y:req.y,z:req.z,name:b?b.name:null,state:b?b.getProperties():null}; }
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
    case 'optMetrics': return optMetrics;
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
      if(cfg.host==='127.0.0.1'&&cfg.port===25565&&!cfg.idleOnly){
        try{
          const fifo=require('path').join(require('os').homedir(),'mc-server','console.in');
          fs.appendFileSync(fifo,'kill '+cfg.username+'\n');
          for(let i=0;i<30&&bot.health<20;i++) await new Promise(r=>setTimeout(r,500));
          autopilot.manualHoldUntil=0;
          return {ok:bot.health>=20,method:'local-console',before,position:bot.entity.position,hp:bot.health,food:bot.food,inventory:invSummary()};
        }catch(e){ console.log('local console respawn fail',String(e.message||e)); }
      }
      await clearHeadObstacles('intentional-respawn').catch(()=>[]);
      for(let i=0;i<10&&bot.health<=4;i++){
        bot.setControlState('jump',true);
        await new Promise(r=>setTimeout(r,380));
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
      await safeDig(block);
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
        const logMode=[...names].some(n=>n.endsWith('_log'));
        let found=bot.findBlocks({matching:b=>names.has(b.name),maxDistance:req.maxDistance||48,count:600})
          .filter(pos=>(!req.homeMaxDistance||!autopilot.home||Math.hypot(pos.x-autopilot.home.x,pos.z-autopilot.home.z)<=req.homeMaxDistance)&&(!logMode||!autopilot.home||(pos.y>=autopilot.home.y-2&&pos.y<=autopilot.home.y+6&&pos.x<=autopilot.home.x+6&&pos.z>=autopilot.home.z-8))&&pos.y<=bot.entity.position.y+(logMode?6:4)&&pos.y>=bot.entity.position.y-(logMode?6:8)&&!(autopilot.home&&Math.hypot(pos.x-autopilot.home.x,pos.z-autopilot.home.z)<7&&pos.y<autopilot.home.y-1)&&(!logMode&&autopilot.home?(pos.y>=autopilot.home.y-4&&pos.z>=autopilot.home.z-2&&pos.x<=autopilot.home.x+2&&!(pos.x>=autopilot.home.x-4&&pos.x<=autopilot.home.x+2&&pos.z>=autopilot.home.z-1&&pos.z<=autopilot.home.z+9&&pos.y<autopilot.home.y-1)&&!(pos.x>autopilot.home.x+1&&pos.z>=autopilot.home.z+2&&pos.z<=autopilot.home.z+10&&pos.y<autopilot.home.y-1)):true)&&collectApproachPositions(pos,logMode).length);
        if(logMode){
          const lowest=new Map();
          for(const pos of found){ const k=pos.x+','+pos.z; if(!lowest.has(k)||pos.y<lowest.get(k).y) lowest.set(k,pos); }
          found=[...lowest.values()];
        }
        if(!logMode){
          found=found.filter(pos=>{
            const aps=collectApproachPositions(pos,logMode);
            const below=blockName(pos.offset(0,-1,0));
            const dropSafe=isHouseSolid(below)||aps.some(ap=>ap.y>=pos.y-1&&ap.y<=pos.y+1);
            return dropSafe&&aps.some(ap=>ap.y>=pos.y&&ap.y<=pos.y+1);
          });
        }
        const approachCache=new Map(found.map(pos=>[pos.x+','+pos.y+','+pos.z,collectApproachPositions(pos,logMode)]));
        const collectScore=pos=>{ const ap=approachCache.get(pos.x+','+pos.y+','+pos.z)||[]; const near=ap.length?ap[0].dist:99;
          const blocked=(autopilot.blacklist||[]).some(c=>Date.now()<c.until&&Math.abs(pos.x-c.x)<=1&&Math.abs(pos.z-c.z)<=1)?25:0;
          const danger=(autopilot.memory.dangerZones||[]).some(d=>Math.hypot(pos.x-d.x,pos.z-d.z)<=3)?8:0;
          const homePenalty=autopilot.home?Math.max(0,Math.hypot(pos.x-autopilot.home.x,pos.z-autopilot.home.z)-40)*2:0;
          const belowName=blockName(pos.offset(0,-1,0));
          const cliffPenalty=(!logMode&&!isHouseSolid(belowName))?30:0;
          const westCliff=(autopilot.home&&pos.x<autopilot.home.x-12)?40:0; const lowPenalty=Math.max(0,bot.entity.position.y-pos.y-1)*12;
          const eastCliff=(autopilot.home&&pos.x>autopilot.home.x+3&&pos.y<autopilot.home.y-2)?60:0;
          const hostilePenalty=Object.values(bot.entities).filter(e=>e&&e.position&&HOSTILES.has(e.name)).some(h=>Math.hypot(pos.x-h.position.x,pos.z-h.position.z)<12&&Math.abs(pos.y-h.position.y)<6)?80:0;
          const sectorPenalty=(autopilot.memory.avoidSectors||[]).some(sec=>sec.until>Date.now()&&Math.abs(((Math.atan2(pos.z-bot.entity.position.z,pos.x-bot.entity.position.x)-sec.angle+Math.PI*3)%(Math.PI*2))-Math.PI)<0.6)?30:0;
          return near+Math.abs(pos.y-bot.entity.position.y)*2+blocked+danger+homePenalty+cliffPenalty+westCliff+lowPenalty+eastCliff+hostilePenalty+sectorPenalty; };
        const blocks=found.sort((a,b)=>collectScore(a)-collectScore(b));
        if(!blocks.length){ errors.push('no reachable '+(logMode?'trunk-base log':'block')+' with adjacent standing spot'); break; }
        let done=false;
        for(const pos of blocks.slice(0,24)) {
          throwIfCancelled(cancelToken);
          try {
            if(bot.entity.position.distanceTo(pos.offset(0.5,0.5,0.5))>4.5){
              let approached=false, approachError=null;
              for(const ap of (approachCache.get(pos.x+','+pos.y+','+pos.z)||collectApproachPositions(pos,logMode)).slice(0,6)){
                throwIfCancelled(cancelToken);
                try{
                  const apDist=bot.entity.position.distanceTo(new Vec3(ap.x,ap.y,ap.z));
                  if(apDist>14){
                    const steps=Math.ceil(apDist/10);
                    for(let si=1;si<steps;si++){
                      throwIfCancelled(cancelToken);
                      const f=si/steps, sx=bot.entity.position.x+(ap.x-bot.entity.position.x)*f, sz=bot.entity.position.z+(ap.z-bot.entity.position.z)*f;
                      try{ await gotoPos(sx,bot.entity.position.y,sz,2,Math.max(4000,Math.min(12000,collectDeadline-Date.now())),cancelToken); }catch(e){ throwIfCancelled(cancelToken); }
                    }
                  }
                  await gotoPos(ap.x,ap.y,ap.z,1,Math.max(5000,Math.min(18000,collectDeadline-Date.now())),cancelToken);
                }catch(e){ throwIfCancelled(cancelToken); approachError=e; }
                if(bot.entity.position.distanceTo(pos.offset(0.5,0.5,0.5))<=4.5){ approached=true; break; }
              }
              if(!approached) throw new Error('approach failed '+blockName(pos)+' at '+pos.x+','+pos.y+','+pos.z+': '+String(approachError?.message||'out of reach'));
            }
            const block=bot.blockAt(pos); if(!block||!names.has(block.name)) continue;
            await equipToolFor(block); throwIfCancelled(cancelToken); await bot.lookAt(pos.offset(0.5,0.5,0.5),true); const beforeInv=invSummary().reduce((a,i)=>a+i.count,0); await bot.dig(block); throwIfCancelled(cancelToken); done=true;
            await new Promise(r=>setTimeout(r,600));
            for(let pi=0;pi<16;pi++){
              throwIfCancelled(cancelToken);
              if(invSummary().reduce((a,i)=>a+i.count,0)>beforeInv) break;
              const drop=Object.values(bot.entities).filter(e=>e&&e.position&&e.name==='item'&&e.position.distanceTo(bot.entity.position)<6&&Math.abs(e.position.y-bot.entity.position.y)<=2.5&&(!autopilot.home||e.position.y>=autopilot.home.y-4)).sort((a,b)=>a.position.distanceTo(bot.entity.position)-b.position.distanceTo(bot.entity.position))[0];
              if(!drop) break;
              directMoveToward(drop.position,bot.food>12); bot.setControlState('jump',drop.position.y>bot.entity.position.y+0.4);
              await new Promise(r=>setTimeout(r,300));
            }
            clearControls();
            if(isHouseSolid(blockName(pos.offset(0,-1,0)))){ try{ await gotoPos(pos.x,pos.y+1,pos.z,0,5000,cancelToken); }catch(e){throwIfCancelled(cancelToken);} }
            await pickupNearby(cancelToken).catch(e=>{throwIfCancelled(cancelToken);}); const afterInv=invSummary().reduce((a,i)=>a+i.count,0); if(afterInv>beforeInv) got++; else errors.push('dug but no pickup at '+pos); break;
          } catch(e){throwIfCancelled(cancelToken); errors.push(String(e.message||e)); autopilot.blacklist.push({x:pos.x,z:pos.z,until:Date.now()+60000});}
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

    case 'climbOutDeposit': {
      discardAllExecutions('climb-out-deposit',{scheduleRetry:false});
      autopilot.goal={type:'idle'}; autopilot.currentTaskId=null;
      autopilot.manualBusy=(autopilot.manualBusy||0)+1;
      const startY=bot.entity.position.y;
      try{
        let stair=null, water=null;
        for(let round=0;round<8&&bot.entity.position.y<66;round++){
          const beforeY=bot.entity.position.y;
          const targetY=Math.min(68,Math.ceil(beforeY)+40);
          stair=await chunkDigStairRecovery(null,targetY).catch(e=>{apEvent('climb-out-stair-fail',String(e.message||e));return false;});
          apEvent('climb-out-stair',round+' '+String(stair)+' y '+beforeY.toFixed(1)+'->'+bot.entity.position.y.toFixed(1));
          if(bot.entity.position.y>=66) break;
          const waters=bot.findBlocks({matching:b=>b&&(b.name==='water'||b.name==='bubble_column'),maxDistance:8,count:100})||[];
          const nearWater=waters.some(w=>Math.hypot(bot.entity.position.x-(w.x+0.5),bot.entity.position.z-(w.z+0.5))<12&&Math.abs(w.y-bot.entity.position.y)<=8);
          if(nearWater){
            water=await waterVerticalMove(68,null).catch(e=>({ok:false,error:String(e.message||e)}));
            apEvent('climb-out-water',JSON.stringify(water));
            if(bot.entity.position.y>=66) break;
          }
          if(bot.entity.position.y<=beforeY+1) break;
        }
        clearControls();
        const deposited={}; const chestResults=[];
        if(bot.entity.position.y>=60){
          const chests=(bot.findBlocks({matching:b=>b&&['chest','trapped_chest'].includes(b.name),maxDistance:40,count:50})||[])
            .sort((a,b)=>bot.entity.position.distanceTo(a)-bot.entity.position.distanceTo(b));
          const keep=new Set(['netherite_pickaxe','diamond_pickaxe','iron_pickaxe','stone_pickaxe','wooden_pickaxe','golden_pickaxe','netherite_shovel','diamond_shovel','iron_shovel','stone_shovel','netherite_sword','diamond_sword','iron_sword','stone_sword','netherite_axe','diamond_axe','iron_axe','stone_axe','shield']);
          for(const cp of chests){
            const center=cp.offset(0.5,0.5,0.5);
            let approached=bot.entity.position.distanceTo(center)<=4.5;
            if(!approached){
              for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[2,0],[-2,0],[0,2],[0,-2]]){
                try{ await gotoPos(cp.x+dx+0.5,cp.y,cp.z+dz+0.5,0.7,20000,null); }catch(_){}
                if(bot.entity.position.distanceTo(center)<=4.5){ approached=true; break; }
              }
            }
            if(!approached){ chestResults.push({x:cp.x,y:cp.y,z:cp.z,error:'approach failed'}); continue; }
            const block=bot.blockAt(cp);
            if(!block||!['chest','trapped_chest'].includes(block.name)) continue;
            await bot.lookAt(center,true).catch(()=>{});
            let chest=null; const one={};
            try{
              chest=await withTimeout(bot.openChest(block),8000,'open deposit chest');
              for(const item of [...bot.inventory.items()]){
                if(keep.has(item.name)||FOOD_ITEM_NAMES.includes(item.name)) continue;
                try{ await chest.deposit(item.type,null,item.count); one[item.name]=(one[item.name]||0)+item.count; deposited[item.name]=(deposited[item.name]||0)+item.count; }
                catch(e){ if(/destination full/i.test(String(e.message||e))){ one.full=true; break; } one.error=String(e.message||e); }
              }
            }catch(e){ one.error=String(e.message||e); }
            finally{ try{chest?.close();}catch(_){} }
            chestResults.push({x:cp.x,y:cp.y,z:cp.z,deposited:one});
            if(!bot.inventory.items().some(i=>!keep.has(i.name)&&!FOOD_ITEM_NAMES.includes(i.name))) break;
          }
        }
        const remaining=invSummary();
        const depText=Object.entries(deposited).map(([k,v])=>k+' '+v).join(', ')||'なし';
        try{ bot.chat('地上へ戻ってチェストへ保管しました。入った物: '+depText+'。ツールと食料は残しています。'); }catch(_){}
        return {ok:bot.entity.position.y>=60,startY,position:bot.entity.position,hp:bot.health,food:bot.food,stair,water,deposited,chestResults,remaining};
      } finally {
        clearControls();
        autopilot.manualBusy=Math.max(0,(autopilot.manualBusy||1)-1);
      }
    }
    case 'say': { const text=String(req.text||''); bot.chat(text); console.log('minecraft-chat-sent',JSON.stringify({time:new Date().toISOString(),message:text})); return {ok:true}; }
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
      if (['observe','stop','setGoal','clearGoal','setHome','autopilot','addTask','cancelTask','listTasks','executionStatus','executionSelfTest','interventionStatus','commanderSummary','curriculum','skillLibrary','listSkills','skillStatus','cancelSkill','runSkill','quit','lidar','plan','optMetrics','perception'].includes(req.cmd)) {
        try { send(sock, { id: req.id ?? null, ok: true, result: await handle(req) }); }
        catch (e) { send(sock, { id: req.id ?? null, ok: false, error: String(e.message || e) }); }
      } else {
        requestChain = requestChain.then(async () => { const manualWork=['goto','control','dig','craft','place','collect','chest','cook','activate','useItem','useOn','clearHead','fight','equipBest','eatBest'].includes(req.cmd); autopilot.manualBusy++; if(manualWork){ autopilot.exploreTarget=null; autopilot.exploreUntil=0; autopilot.manualHoldUntil=Date.now()+20000; } try{bot.pathfinder.stop();}catch(_){} clearControls(); try { send(sock, { id: req.id ?? null, ok: true, result: await handle(req) }); } catch (e) { send(sock, { id: req.id ?? null, ok: false, error: String(e.message || e) }); } finally { autopilot.manualBusy=Math.max(0,autopilot.manualBusy-1); if(manualWork) autopilot.manualHoldUntil=Date.now()+(req.cmd==='control'?600:3000); autopilot.pathKey=''; } });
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
  autopilot.spawnedAt=Date.now(); autopilot.blacklist=[];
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
setInterval(() => { if (Date.now() - lastControlAt > 3000 && !autopilot.skills.some(sk=>sk.name==="chunk_dig"&&sk.status==="running")) clearControls(); }, 500);
