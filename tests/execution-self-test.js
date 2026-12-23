const fs=require('fs'), vm=require('vm'), path=require('path');
const src=fs.readFileSync(path.join(__dirname,'..','linux-agent','agent.js'),'utf8');
// 同じ名前を2回定義すると、後ろの定義が前の定義を黙って置き換えてしまう
const defined=[...src.matchAll(/^(?:async )?function\*? ([A-Za-z0-9_]+)|^(?:const|let|class) ([A-Za-z0-9_]+)/gm)].map(m=>m[1]||m[2]);
const twice=defined.filter((n,i)=>defined.indexOf(n)!==i); if(twice.length) throw new Error('defined twice: '+twice.join(', '));
const start=src.indexOf('// ===== Priority 1-3:');
const end=src.indexOf('function setupMovements(){',start);
if(start<0||end<0) throw new Error('helper segment not found');
const logs=[];
const ctx={
 console, Date, Math, JSON, Set, Map, Promise,
 cfg:{idleOnly:false,token:'test'},
 bot:{health:20,food:20,time:{timeOfDay:1000},entity:{position:{x:0,y:64,z:0,distanceTo(o){return Math.hypot(this.x-o.x,this.y-o.y,this.z-o.z)}}},pathfinder:{stop(){}},inventory:{items:()=>[]}},
 autopilot:{goal:{type:'idle'},home:{x:0,y:64,z:0},bed:{x:1,y:64,z:0},tasks:[],skills:[],currentTaskId:null,blacklist:[],memory:{},emergency:null,manualBusy:0,exploreTarget:null,exploreUntil:0,history:[]},
 apEvent:(t,d)=>logs.push([t,d]), saveAutopilotState:()=>{}, recordSkillOutcome:()=>{}, selectTask:()=>null,
 forceReturnHome:(reason,opts)=>({id:999,type:'home',status:'running',reason,opts}),
 timeInfo:()=>({night:false,secToNight:500,secToDawn:800,homeDist:0,homeEtaSec:30,shouldHeadHome:false}),
 dangerInfo:()=>({score:0,reasons:[],hostile:null}), nearestThreat:()=>null,
 clearControls:()=>{}, invSummary:()=>[], Vec3:class{constructor(x,y,z){this.x=x;this.y=y;this.z=z}},
};
ctx.globalThis=ctx;
vm.createContext(ctx);
// 自己テストは家の間取りの関数も使うので、定義だけ一緒に読み込む
const definition=name=>{ const at=src.indexOf('\nfunction '+name+'('); if(at<0) throw new Error('function not found: '+name); return src.slice(at,src.indexOf('\n}',at)+2); };
vm.runInContext(src.slice(start,end)+['housePlan','houseRequiredCells'].map(definition).join('\n'),ctx,{filename:'execution-helpers.js'});
const result=ctx.runExecutionSelfTests();
console.log(JSON.stringify(result,null,2));
if(!result.ok) process.exit(1);
// Log-replay equivalent: old exception conditions must trigger emergency and retry cooldowns.
const oldNight=ctx.emergencyReasonsForState({idleOnly:false,sleeping:false,dead:false,hp:8.7,food:15,night:true,secToNight:0,homeDist:45,bedDist:45,homeEtaSec:200,hostileDist:16,dangerScore:70,activeNonSafe:true,stagnantSec:300});
console.log('old-exception-replay',oldNight);
for(const r of ['night-away-from-bed','home-distance-limit','danger-score','stagnation']) if(!oldNight.includes(r)) throw new Error('missing '+r);
const rec=ctx.scheduleRetry('hunt_food','emergency:night-away-from-bed',{count:4,searchRadius:32});
console.log('night-retry',rec);
if(rec.class!=='night'||rec.fallbackAction!=='sleep'||!ctx.retryInfo('hunt_food').active) throw new Error('night retry failed');
const rec2=ctx.scheduleRetry('hunt_food','timeout:no-prey-explore',{count:4,searchRadius:32});
console.log('timeout-retry-after-night',rec2);
// 獲物が見つからなかった時は、数を減らして探す範囲を広げる（agent.js の no-prey の扱い）
if(rec2.failures!==2||rec2.nextParams.count!==1||rec2.nextParams.searchRadius!==44) throw new Error('timeout retry failed');
console.log('ALL PRIORITY123 TESTS PASS');
