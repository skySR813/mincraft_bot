#!/usr/bin/env python3
import json, socket, time, math, sys
from pathlib import Path

ENV={}
for line in Path(__file__).with_name('agent.env').read_text().splitlines():
    if '=' in line:
        k,v=line.split('=',1); ENV[k]=v
sock=socket.create_connection(('127.0.0.1',3210),timeout=300)
f=sock.makefile('rw',encoding='utf-8',newline='\n')
print(f.readline().strip(),flush=True)
seq=0

def req(cmd,**kw):
    global seq; seq+=1
    f.write(json.dumps({'id':seq,'token':ENV['AGENT_TOKEN'],'cmd':cmd,**kw})+'\n'); f.flush()
    while True:
        line=f.readline()
        if not line: raise RuntimeError('agent disconnected')
        r=json.loads(line)
        if r.get('id')==seq:
            if not r.get('ok'): raise RuntimeError(r.get('error'))
            return r.get('result')

def log(*a): print(time.strftime('%H:%M:%S'),*a,flush=True)
def obs(): return req('observe')
def count(o,name): return sum(i['count'] for i in o['inventory'] if i['name']==name)
def count_suffix(o,suffix): return sum(i['count'] for i in o['inventory'] if i['name'].endswith(suffix))
def inv(o): return {i['name']:i['count'] for i in o['inventory']}
def safe(o=None):
    o=o or obs()
    hostiles=[e for e in o['entities'] if e['name'] in {'zombie','skeleton','spider','creeper','enderman','witch','drowned','husk','stray'} and e['distance']<14]
    if hostiles:
        e=hostiles[0]; log('hostile',e['name'],round(e['distance'],1))
        if e['distance']<3.2:
            try:req('attack',entityId=e['id'])
            except Exception as ex: log('attack err',ex)
        p=o['position']; dx=p['x']-e['position']['x']; dz=p['z']-e['position']['z']; d=max(1,math.hypot(dx,dz))
        try:req('goto',x=p['x']+dx/d*18,y=p['y'],z=p['z']+dz/d*18,range=2,timeoutMs=20000)
        except Exception as ex: log('flee err',ex)
        o=obs()
    if o['food']<=14 or (o['health']<16 and o['food']<20):
        for food in ['cooked_beef','cooked_mutton','cooked_porkchop','cooked_chicken','bread','baked_potato','apple','sweet_berries']:
            if count(o,food):
                try:
                    req('equip',item=food); req('eat'); log('ate',food)
                except Exception as ex: log('eat err',ex)
                break
    return o

def try_req(label,cmd,**kw):
    try:
        r=req(cmd,**kw); log(label,'ok',str(r)[:300]); return r
    except Exception as e:
        log(label,'ERR',e); return None

def collect(names,n,maxd=56):
    safe(); return try_req(f'collect {names} x{n}','collect',names=names,count=n,maxDistance=maxd)
def craft(item,n=1): return try_req(f'craft {item} x{n}','craft',item=item,count=n)
def goto(x,y,z,r=1,t=45000): return try_req(f'goto {x:.1f},{y:.1f},{z:.1f}','goto',x=x,y=y,z=z,range=r,timeoutMs=t)
def place(item,x,y,z):
    goto(x,y,z,2,20000)
    return try_req(f'place {item} {x},{y},{z}','place',item=item,x=x,y=y,z=z)

def hunt(names,want_drops=None,max_rounds=30):
    for _ in range(max_rounds):
        o=safe(); targets=[e for e in o['entities'] if e['name'] in names]
        if not targets:
            log('no hunt target',names); return False
        e=targets[0]; log('hunt',e['name'],round(e['distance'],1),e['position'])
        for weapon in ['stone_sword','wooden_sword','stone_axe','wooden_axe']:
            if count(o,weapon): try_req('equip weapon','equip',item=weapon); break
        for __ in range(12):
            o=obs(); cur=[x for x in o['entities'] if x['id']==e['id']]
            if not cur: break
            e=cur[0]
            if e['distance']<=3.2:
                try_req('attack prey','attack',entityId=e['id']); time.sleep(.7)
            else:
                goto(e['position']['x'],e['position']['y'],e['position']['z'],1,15000)
        # pickup drops by walking to item entities
        for __ in range(6):
            o=obs(); items=[x for x in o['entities'] if x['name']=='item' and x['distance']<16]
            if not items: break
            goto(items[0]['position']['x'],items[0]['position']['y'],items[0]['position']['z'],0,10000); time.sleep(.3)
        o=obs(); log('after hunt inv',inv(o))
        if want_drops and all(count(o,k)>=v for k,v in want_drops.items()): return True
        if not want_drops: return True
    return False

o=safe(); log('start',o['position'],'hp',o['health'],'food',o['food'],'time',o['timeOfDay'],'inv',inv(o))
base_x,base_y,base_z=-10,118,6
log('base center candidate',base_x,base_y,base_z)

# Phase 1: wood and basic tools
collect(['spruce_log','oak_log','birch_log','dark_oak_log'],max(0,36-count_suffix(o,'_log')),64)
o=obs(); log('wood inv',inv(o),'time',o['timeOfDay'])
log_name=next((n for n in ['spruce_log','oak_log','birch_log','dark_oak_log'] if count(o,n)>=8),None)
plank_name=(log_name.replace('_log','_planks') if log_name else 'spruce_planks')
if log_name: craft(plank_name,min(28,count(o,log_name)))
craft('stick',2)
craft('crafting_table',1)
craft('wooden_pickaxe',1)
craft('wooden_axe',1)
craft('wooden_sword',1)
o=obs(); log('tools inv',inv(o),'time',o['timeOfDay'])

# Phase 2: hut 5x5, walls 3 high, roof, doorway on +z side
# Clear plants / logs in footprint at feet/head where needed by digging via collect-like direct dig requests.
for dx in range(-2,3):
    for dz in range(-2,3):
        for dy in range(0,3):
            x,y,z=base_x+dx,base_y+dy,base_z+dz
            # only attempt; protected/air errors ignored
            try:req('dig',x=x,y=y,z=z)
            except Exception: pass
# floor patch with planks where below is not solid according to map is skipped; grass floor is fine.
wall_positions=[]
for level in range(3):
    for dx in range(-2,3):
        for dz in range(-2,3):
            if max(abs(dx),abs(dz))!=2: continue
            if dz==2 and dx==0 and level<2: continue
            wall_positions.append((base_x+dx,base_y+level,base_z+dz))
for x,y,z in wall_positions:
    o=obs()
    if count(o,plank_name)<8:
        log_name2=next((n for n in ['spruce_log','oak_log','birch_log'] if count(o,n)>0),None)
        if log_name2: craft(log_name2.replace('_log','_planks'),count(o,log_name2))
        else: collect(['spruce_log','oak_log'],12,64); o=obs(); craft(plank_name,10)
    place(plank_name,x,y,z)
# roof
for dx in range(-2,3):
    for dz in range(-2,3):
        place(plank_name,base_x+dx,base_y+3,base_z+dz)
o=obs(); log('hut built?',o['position'],'inv',inv(o),'time',o['timeOfDay'])
# door
door_name=plank_name.replace('_planks','_door')
if count(obs(),plank_name)>=6: craft(door_name,1)
goto(base_x,base_y,base_z+4,1,20000)
place(door_name,base_x,base_y,base_z+2)
# crafting table inside corner (dig old table if present nearby first is optional)
goto(base_x,base_y,base_z,1,20000)
if count(obs(),'crafting_table')==0:
    # collect placed table nearby if any
    collect(['crafting_table'],1,16)
if count(obs(),'crafting_table')==0 and count(obs(),plank_name)>=4: craft('crafting_table',1)
place('crafting_table',base_x-1,base_y,base_z-1)

# Phase 3: stone, furnace, chest, torches
o=obs()
if count(o,'wooden_pickaxe') or count(o,'stone_pickaxe'):
    try_req('equip pickaxe','equip',item='stone_pickaxe' if count(o,'stone_pickaxe') else 'wooden_pickaxe')
collect(['stone','cobblestone','andesite','diorite','granite'],28,64)
o=obs(); log('stone inv',inv(o),'time',o['timeOfDay'])
if count(o,'cobblestone')>=3: craft('stone_pickaxe',1)
if count(obs(),'cobblestone')>=3: craft('stone_axe',1)
if count(obs(),'cobblestone')>=2: craft('stone_sword',1)
if count(obs(),'cobblestone')>=8: craft('furnace',1)
goto(base_x,base_y,base_z,1,30000)
place('furnace',base_x+1,base_y,base_z-1)
if count(obs(),plank_name)<8:
    collect(['spruce_log','oak_log'],8,64); craft(plank_name,6)
craft('chest',1); place('chest',base_x-1,base_y,base_z+1)
# charcoal + torches if no coal
o=obs()
if count(o,'coal')==0 and count(o,'charcoal')==0:
    raw_log=next((n for n in ['spruce_log','oak_log','birch_log'] if count(o,n)>0),None)
    if not raw_log:
        collect(['spruce_log','oak_log'],4,64); o=obs(); raw_log=next((n for n in ['spruce_log','oak_log'] if count(o,n)>0),None)
    if raw_log: try_req('cook charcoal','cook',item=raw_log,count=2)
o=obs()
if count(o,'coal') or count(o,'charcoal'): craft('torch',2)
for pos in [(base_x-1,base_y+2,base_z-2),(base_x+1,base_y+2,base_z+2)]:
    if count(obs(),'torch'): place('torch',*pos)

# Phase 4: food + wool + bed. Explore in expanding directions if needed.
for attempt in range(8):
    o=safe(); log('survival loop',attempt,'time',o['timeOfDay'],'hp',o['health'],'food',o['food'],'inv',inv(o),'entities',[(e['name'],round(e['distance'])) for e in o['entities'][:12]])
    wool=sum(count(o,c+'_wool') for c in ['white','black','gray','light_gray','brown','pink'])
    food_items=sum(count(o,n) for n in ['cooked_beef','cooked_mutton','cooked_porkchop','cooked_chicken','beef','mutton','porkchop','chicken'])
    if wool>=3 and food_items>=2: break
    if any(e['name']=='sheep' for e in o['entities']) and wool<3:
        hunt({'sheep'})
    elif any(e['name'] in {'cow','pig','chicken'} for e in o['entities']) and food_items<3:
        hunt({'cow','pig','chicken'})
    else:
        # scout cardinal points, return toward base between scouts
        ang=attempt*math.pi/2
        goto(base_x+math.cos(ang)*36,base_y,base_z+math.sin(ang)*36,2,60000)
    # night: go home, sleep if bed else stay inside
    o=obs()
    if o['timeOfDay']>12000:
        goto(base_x,base_y,base_z,1,60000)
        wool_colors=[c for c in ['white','black','gray','light_gray','brown','pink'] if count(obs(),c+'_wool')>=3]
        if wool_colors:
            craft(wool_colors[0]+'_bed',1); place(wool_colors[0]+'_bed',base_x+1,base_y,base_z+1)
            try_req('sleep','sleep')
        else:
            log('night in hut, waiting')
            while obs()['timeOfDay']>12000:
                safe(); time.sleep(10)
# cook raw food
for raw in ['beef','mutton','porkchop','chicken']:
    if count(obs(),raw): try_req('cook '+raw,'cook',item=raw,count=8)
safe()
# bed final
o=obs(); wool_colors=[c for c in ['white','black','gray','light_gray','brown','pink'] if count(o,c+'_wool')>=3]
if wool_colors and not any(count(o,c+'_bed') for c in ['white','black','gray','light_gray','brown','pink']):
    if count(o,plank_name)<3: collect(['spruce_log','oak_log'],4,64); craft(plank_name,3)
    craft(wool_colors[0]+'_bed',1)
goto(base_x,base_y,base_z,1,60000)
bed_name=next((c+'_bed' for c in ['white','black','gray','light_gray','brown','pink'] if count(obs(),c+'_bed')),None)
if bed_name: place(bed_name,base_x+1,base_y,base_z+1)
o=safe(); log('FINAL base',base_x,base_y,base_z,'pos',o['position'],'hp',o['health'],'food',o['food'],'time',o['timeOfDay'],'inv',inv(o))
try_req('say','say',text='拠点完成')
