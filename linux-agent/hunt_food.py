from agent_cmd import req, summary
import time, math
BASE=(-10,118,6)
def inv(o): return {i['name']:i['count'] for i in o['inventory']}
def hunt(names):
    for _ in range(20):
        o=summary(); targets=[e for e in o['entities'] if e['name'] in names]
        if not targets: return False
        e=targets[0]; print('TARGET',e,flush=True)
        req('equip',item='stone_sword')
        for __ in range(15):
            o=req('observe'); cur=[x for x in o['entities'] if x['id']==e['id']]
            if not cur: break
            e=cur[0]
            if e['distance']<=3.2:
                req('attack',entityId=e['id']); time.sleep(.7)
            else:
                req('goto',x=e['position']['x'],y=e['position']['y'],z=e['position']['z'],range=1,timeoutMs=20000)
        for __ in range(10):
            o=req('observe'); items=[x for x in o['entities'] if x['name']=='item' and x['distance']<20]
            if not items: break
            req('goto',x=items[0]['position']['x'],y=items[0]['position']['y'],z=items[0]['position']['z'],range=0,timeoutMs=12000); time.sleep(.3)
        summary(); return True
    return False

for attempt in range(10):
    o=summary(); d=inv(o)
    wool=sum(d.get(c+'_wool',0) for c in ['white','black','gray','light_gray','brown','pink'])
    food=sum(d.get(n,0) for n in ['beef','mutton','porkchop','chicken','cooked_beef','cooked_mutton','cooked_porkchop','cooked_chicken'])
    print('CHECK wool',wool,'food',food,'time',o['timeOfDay'],flush=True)
    if wool>=3 and food>=3: break
    if o['timeOfDay']>11500:
        req('goto',x=BASE[0],y=BASE[1],z=BASE[2],range=1,timeoutMs=60000); break
    if any(e['name']=='sheep' for e in o['entities']) and wool<3:
        hunt({'sheep'})
    elif any(e['name'] in {'cow','pig','chicken'} for e in o['entities']):
        hunt({'cow','pig','chicken'})
    else:
        ang=attempt*math.pi/3
        req('goto',x=BASE[0]+math.cos(ang)*40,y=BASE[1],z=BASE[2]+math.sin(ang)*40,range=2,timeoutMs=70000)
# return, cook, eat, bed/torch
req('goto',x=BASE[0],y=BASE[1],z=BASE[2],range=1,timeoutMs=90000)
for raw in ['beef','mutton','porkchop','chicken']:
    if inv(req('observe')).get(raw): req('cook',item=raw,count=8)
o=summary(); d=inv(o)
for food in ['cooked_beef','cooked_mutton','cooked_porkchop','cooked_chicken']:
    if d.get(food) and o['food']<20:
        req('equip',item=food); req('eat'); o=summary(); d=inv(o)
# charcoal/torch
if not d.get('coal') and not d.get('charcoal') and d.get('spruce_log'):
    req('cook',item='spruce_log',count=2); o=summary(); d=inv(o)
if d.get('coal') or d.get('charcoal'):
    req('craft',item='torch',count=2)
    req('place',item='torch',x=-11,y=120,z=4)
    req('place',item='torch',x=-9,y=120,z=8)
# bed
o=summary(); d=inv(o)
for c in ['white','black','gray','light_gray','brown','pink']:
    if d.get(c+'_wool',0)>=3:
        req('craft',item=c+'_bed',count=1); time.sleep(1)
        req('place',item=c+'_bed',x=-9,y=118,z=7); break
summary(); print('HUNT_DONE',flush=True)
