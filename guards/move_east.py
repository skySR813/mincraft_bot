import os,sys,time,math,contextlib,io,collections
os.chdir(os.path.expanduser('~/mc-ros-prototype/linux-agent')); sys.path.insert(0,os.getcwd())
from agent_cmd import req
def q(c,**k):
    with contextlib.redirect_stdout(io.StringIO()): return req(c,**k)
def log(*a): print(time.strftime('%H:%M:%S'),*a,flush=True)
def block(x,y,z):
    b=q('block',x=x,y=y,z=z); return b.get('name') if b else None
AIR={'air','cave_air','void_air'}
HAZ={'lava','water','fire','soul_fire','magma_block','powder_snow'}
PROT={'spawner','trial_spawner','vault','chest','trapped_chest','ender_chest','barrel','bedrock'}
BUILD_SUB=('planks','door','bed','crafting_table','furnace','fence','torch','lantern','glass','brick','stairs','slab','wool','carpet','sign','anvil','enchanting','bookshelf','shulker','hopper','dispenser','dropper','piston','observer','redstone','rail','ladder','scaffolding','concrete','terracotta','glazed','waxed','cut_copper','copper_block','copper_bulb','copper_grate','copper_door','copper_trapdoor','tuff_bricks','polished','chiseled','smooth_stone','stone_bricks','cobblestone_wall','iron_bars','chain','beacon','lectern','loom','smithing','stonecutter','grindstone','cartography','fletching','composter','cauldron','bell','campfire','soul_campfire','flower_pot','item_frame','armor_stand','banner','candle','pointed_dripstone','amethyst')
def is_build(n):
    return n and any(s in n for s in BUILD_SUB)
placed=0; flag=os.path.exists('no_scaffold.flag')
def place_floor(x,y,z,o):
    global placed
    inv=collections.Counter(i['name'] for i in o.get('inventory',[]))
    item=next((n for n in ('dirt','stone','deepslate','cobblestone','andesite','diorite','granite','tuff') if inv.get(n,0)>0),None)
    if not item: log('STOP no place item'); return False
    if os.path.exists('no_scaffold.flag'): os.remove('no_scaffold.flag')
    try:
        r=q('place',item=item,x=x,y=y,z=z); placed+=1; log('placed',item,x,y,z,'total',placed)
    finally:
        open('no_scaffold.flag','w').close()
    time.sleep(0.4)
    return block(x,y,z) not in AIR
def dig_clear(x,y,z):
    for _ in range(5):
        n=block(x,y,z)
        if n in AIR: return True
        if n in PROT or n in HAZ or is_build(n):
            log('protected/hazard/build dig blocked',x,y,z,n); return False
        q('dig',x=x,y=y,z=z); time.sleep(0.1)
    return block(x,y,z) in AIR
def pos():
    o=q('observe'); return o,o['position']
def shift_north():
    o,p=pos(); bx,by,bz=math.floor(p['x']),math.floor(p['y']),math.floor(p['z'])
    if bz<=272: log('STOP cannot shift north more',p); return False
    log('shift north from',p)
    if block(bx,by-1,bz-1) in AIR:
        if not place_floor(bx,by-1,bz-1,o): return False
    for yy in (by+1,by):
        if not dig_clear(bx,yy,bz-1): return False
    q('goto',x=bx+0.5,y=by,z=bz-0.5,range=0.4,timeoutMs=15000)
    o2,p2=pos(); log('shifted to',p2)
    return p2['z']<p['z']-0.5
def step_east_up():
    o,p=pos(); bx,by,bz=math.floor(p['x']),math.floor(p['y']),math.floor(p['z']); ax=bx+1
    floor=block(ax,by,bz)
    cells=[block(ax,yy,bz) for yy in (by+1,by+2)]
    above=block(ax,by+3,bz)
    if floor in PROT or floor in HAZ or is_build(floor) or any(c in PROT or c in HAZ or is_build(c) for c in cells) or above in HAZ:
        log('east-up blocked',ax,by,bz,'floor',floor,'cells',cells,'above',above); return 'shift'
    if floor in AIR:
        if not place_floor(ax,by,bz,o): return 'stop'
    for yy in (by+2,by+1):
        if not dig_clear(ax,yy,bz): return 'shift'
    q('goto',x=ax+0.5,y=by+1,z=bz+0.5,range=0.4,timeoutMs=15000)
    o2,p2=pos()
    if not (p2['x']>p['x']+0.6 and p2['y']>p['y']+0.6):
        q('control',controls={'forward':True,'jump':True},yaw=-math.pi/2,pitch=0,durationMs=900); time.sleep(1.1)
        q('control',controls={},durationMs=100); o2,p2=pos()
    if p2['x']>p['x']+0.6 and p2['y']>p['y']+0.6: return 'ok'
    log('east-up step failed',p,'->',p2); return 'retry'
def step_east_level():
    o,p=pos(); bx,by,bz=math.floor(p['x']),math.floor(p['y']),math.floor(p['z']); ax=bx+1
    floor=block(ax,by-1,bz); cells=[block(ax,yy,bz) for yy in (by,by+1)]; ceil=block(ax,by+2,bz)
    if floor in HAZ or any(c in PROT or c in HAZ or is_build(c) for c in cells) or ceil in HAZ or is_build(floor):
        log('east-level blocked',ax,by,bz,'floor',floor,'cells',cells,'ceil',ceil); return 'shift'
    if floor in AIR:
        if not place_floor(ax,by-1,bz,o): return 'stop'
    for yy in (by+1,by):
        if not dig_clear(ax,yy,bz): return 'shift'
    q('goto',x=ax+0.5,y=by,z=bz+0.5,range=0.4,timeoutMs=15000)
    o2,p2=pos()
    if not p2['x']>p['x']+0.6:
        q('control',controls={'forward':True},yaw=-math.pi/2,pitch=0,durationMs=800); time.sleep(1.0)
        q('control',controls={},durationMs=100); o2,p2=pos()
    if p2['x']>p['x']+0.6: return 'ok'
    log('east-level step failed',p,'->',p2); return 'retry'
try:
    o,p=pos(); log('start',p,o['health'],o['food'])
    fails=0
    # Phase A: stair east-up to y>=58
    while True:
        o,p=pos()
        if o['health']<=10: log('STOP low hp',p,o['health']); sys.exit(1)
        if o['food']<=12: q('eatBest'); log('ate, food was',o['food'])
        if p['y']>=52: log('phase A done',p); break
        r=step_east_up()
        if r=='ok': fails=0
        elif r=='shift':
            if not shift_north(): sys.exit(1)
        elif r=='stop': sys.exit(1)
        else:
            fails+=1
            if fails>=3: log('STOP repeated step fail'); sys.exit(1)
        if int(p['x'])%10==0: log('A pos',p,'hp',o['health'],'food',o['food'],'placed',placed)
    # Phase B: level east to x>=-226
    fails=0
    while True:
        o,p=pos()
        if o['health']<=10: log('STOP low hp',p,o['health']); sys.exit(1)
        if o['food']<=12: q('eatBest'); log('ate, food was',o['food'])
        if p['x']>=-226: log('phase B done',p); break
        r=step_east_level()
        if r=='ok': fails=0
        elif r=='shift':
            if not shift_north(): sys.exit(1)
        elif r=='stop': sys.exit(1)
        else:
            fails+=1
            if fails>=3: log('STOP repeated level fail'); sys.exit(1)
        if int(p['x'])%10==0: log('B pos',p,'hp',o['health'],'food',o['food'],'placed',placed)
    # Phase C: stair east-up to surface
    fails=0
    while True:
        o,p=pos(); bx,by,bz=math.floor(p['x']),math.floor(p['y']),math.floor(p['z'])
        above=[block(bx,by+i,bz) for i in range(2,14)]
        if by>=62 and all(a in AIR for a in above):
            log('SURFACE',p,o['health'],o['food']); break
        if by>=78: log('STOP too high no surface',p); break
        r=step_east_up()
        if r=='ok': fails=0
        elif r=='shift':
            if not shift_north(): break
        elif r=='stop': break
        else:
            fails+=1
            if fails>=3: log('STOP phase C fail',p); break
    o,p=pos(); log('END',p,'hp',o['health'],'food',o['food'],'placed',placed)
finally:
    open('no_scaffold.flag','w').close(); log('no_scaffold flag restored')
