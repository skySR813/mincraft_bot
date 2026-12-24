import pathlib,shutil,time
p=pathlib.Path('agent.js');s=p.read_text();shutil.copy(p,f'agent.js.bak-{time.strftime("%Y%m%d-%H%M%S")}-stuck-escape')
# cancel resets busy and stops movement
s=s.replace("function cancelSkill(id){ const sk=autopilot.skills.find(x=>x.id===id); if(!sk) return {ok:false,error:'no skill'};",
"function cancelSkill(id){ const sk=autopilot.skills.find(x=>x.id===id); if(!sk) return {ok:false,error:'no skill'}; autopilot.manualBusy=0; try{bot.pathfinder.stop();}catch(_){} clearControls();")
# collect hard timeout 50s
s=s.replace("const names=new Set(req.names||[]); const want=req.count||1; let got=0; const errors=[];",
"const names=new Set(req.names||[]); const want=req.count||1; let got=0; const errors=[]; const collectDeadline=Date.now()+50000;")
s=s.replace("for(let iter=0;iter<want*4 && got<want;iter++) {",
"for(let iter=0;iter<want*4 && got<want && Date.now()<collectDeadline;iter++) {")
# escape command before observe case
s=s.replace("case 'observe': return observation();",
"""case 'escape': { const start=bot.entity.position.clone(); autopilot.manualBusy=0; autopilot.goal={type:'idle'}; autopilot.currentTaskId=null; try{bot.pathfinder.stop();}catch(_){} clearControls(); await clearHeadObstacles('escape').catch(()=>[]); const angles=[0,Math.PI/2,Math.PI,3*Math.PI/2,Math.PI/4,3*Math.PI/4,5*Math.PI/4,7*Math.PI/4]; let best=null; for(const a of angles){ const tx=start.x+Math.cos(a)*14,tz=start.z+Math.sin(a)*14; const plan=planAStar({x:tx,y:start.y,z:tz}); const score=plan&&plan.waypoints?plan.waypoints.length:999; if(!best||score<best.score) best={a,tx,tz,score}; } const dest={x:best.tx,y:start.y,z:best.tz}; autopilot.blacklist.push({x:Math.floor(start.x),z:Math.floor(start.z),until:Date.now()+180000}); recordFailure('stuck','escape-command'); autopilot.exploreTarget=dest; autopilot.exploreUntil=Date.now()+20000; autopilot.goal={type:'goto',x:dest.x,y:dest.y,z:dest.z,range:2}; autopilot.pathKey=''; directMoveToward(dest,true); return {ok:true,start:{x:start.x,y:start.y,z:start.z},dest,planScore:best.score}; }
    case 'observe': return observation();""")
# idle/manualBusy watchdog in planning loop
s=s.replace("saveAutopilotState();\n},1000);",
"""if(autopilot.manualBusy>0 && Date.now()-(autopilot.manualBusySince||0)>70000){ autopilot.manualBusy=0; apEvent('manual-busy-reset','watchdog'); }
  if(autopilot.manualBusy>0 && !autopilot.manualBusySince) autopilot.manualBusySince=Date.now(); if(!autopilot.manualBusy) autopilot.manualBusySince=0;
  saveAutopilotState();
},1000);""")
# stronger escalation 4/5: direct sprint away + explore
s=s.replace("autopilot.exploreTarget={x:p.x+Math.cos(autopilot.exploreAngle)*18,y:p.y,z:p.z+Math.sin(autopilot.exploreAngle)*18}; autopilot.exploreUntil=Date.now()+10000;",
"autopilot.exploreTarget={x:p.x+Math.cos(autopilot.exploreAngle)*24,y:p.y,z:p.z+Math.sin(autopilot.exploreAngle)*24}; autopilot.exploreUntil=Date.now()+20000; directMoveToward(autopilot.exploreTarget,true);")
p.write_text(s);print('patched2')
