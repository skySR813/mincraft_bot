import pathlib, shutil, time
p=pathlib.Path('agent.js'); s=p.read_text()
shutil.copy(p, f'agent.js.bak-{time.strftime("%Y%m%d-%H%M%S")}-hunger-place-verify')
# hunger thresholds
s=s.replace("(bot.food<=2||bot.health<=4)", "(bot.food<=8||bot.health<=10)")
# place default adjacent if no coords
s=s.replace("case 'place': return await placeItemAt(req.item,req.x,req.y,req.z);",
"case 'place': { if(req.x===undefined){ const b=bot.entity.position.floored(); for(const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,1,0],[-1,1,0],[0,1,1],[0,1,-1]]){ try{ return await placeItemAt(req.item,b.x+dx,b.y+dy,b.z+dz); }catch(_){} } throw new Error('no adjacent place'); } return await placeItemAt(req.item,req.x,req.y,req.z); }")
# ensureTable try y offsets
s=s.replace("for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1]]) {\n    const pos=base.offset(dx,0,dz);",
"for(const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,1,0],[-1,1,0],[0,1,1],[0,1,-1],[2,0,0],[-2,0,0]]) {\n    const pos=base.offset(dx,dy,dz);")
# collect verify inventory: count relevant drops before/after dig; only got++ if inventory increased or block gone and pickup
s=s.replace("await equipToolFor(block); await bot.lookAt(pos.offset(0.5,0.5,0.5),true); await bot.dig(block); done=true;",
"await equipToolFor(block); await bot.lookAt(pos.offset(0.5,0.5,0.5),true); const beforeInv=invSummary().reduce((a,i)=>a+i.count,0); await bot.dig(block); done=true;")
s=s.replace("await pickupNearby().catch(()=>{});\n            got++; break;",
"await pickupNearby().catch(()=>{}); const afterInv=invSummary().reduce((a,i)=>a+i.count,0); if(afterInv>beforeInv) got++; else errors.push('dug but no pickup at '+pos); break;")
# gather skills success only if got>=min(count,?) keep partial as failed with got info
s=s.replace("sk.progress=r.got?1:0; sk.status=r.got?'succeeded':'failed'; sk.reason=r.got?`got ${r.got}`:'no logs reachable';",
"sk.progress=Math.min(1,(r.got||0)/Math.max(1,p.count||8)); sk.status=(r.got>=(p.count||8))?'succeeded':'failed'; sk.reason=`got ${r.got||0}/${p.count||8}`;")
s=s.replace("sk.progress=r.got?1:0; sk.status=r.got?'succeeded':'failed'; sk.reason=r.got?`got ${r.got}`:'no stone reachable';",
"sk.progress=Math.min(1,(r.got||0)/Math.max(1,p.count||24)); sk.status=(r.got>=(p.count||24))?'succeeded':'failed'; sk.reason=`got ${r.got||0}/${p.count||24}`;")
# craft_tools prerequisites: planks/sticks/wood pick/stone collect
old="else if(sk.name==='craft_tools'){ for(const item of ['stone_pickaxe','stone_sword','stone_axe','furnace']){ try{ await craftItem(item,1,undefined); }catch(_){} } sk.status=itemCount('stone_pickaxe')?'succeeded':'failed'; sk.reason=sk.status==='succeeded'?'stone tools ready':'missing materials'; sk.progress=sk.status==='succeeded'?1:0; }"
new="""else if(sk.name==='craft_tools'){ try{ if(itemCount('oak_planks')<8 && itemCount('oak_log')) await craftItem('oak_planks',Math.min(3,itemCount('oak_log')),undefined); if(itemCount('stick')<4) await craftItem('stick',2,undefined); if(!itemCount('wooden_pickaxe')&&!itemCount('stone_pickaxe')) await craftItem('wooden_pickaxe',1,undefined); if(itemCount('cobblestone')<11) await handle({token:cfg.token,cmd:'collect',names:['stone','cobblestone'],count:16,maxDistance:32}); for(const item of ['stone_pickaxe','stone_sword','stone_axe','furnace','chest']){ try{ await craftItem(item,1,undefined); }catch(_){} } }catch(e){} sk.status=itemCount('stone_pickaxe')?'succeeded':'failed'; sk.reason=sk.status==='succeeded'?'stone tools ready':'missing materials cobble='+itemCount('cobblestone')+' planks='+itemCount('oak_planks'); sk.progress=sk.status==='succeeded'?1:0; }"""
s=s.replace(old,new)
p.write_text(s)
print('patched')
