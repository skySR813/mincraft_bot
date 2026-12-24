from agent_cmd import req,summary
import time
BASE=(-10,118,6)
def inv(o):
 d={}
 for i in o['inventory']: d[i['name']]=d.get(i['name'],0)+i['count']
 return d
def wool(o):
 d=inv(o); return {c:d.get(c+'_wool',0) for c in ['white','black','gray','light_gray','brown','pink']}
def hunt_sheep():
 for _ in range(8):
  o=summary(); w=wool(o)
  if max(w.values())>=3: return True
  sheep=[e for e in o['entities'] if e['name']=='sheep']
  if not sheep: return False
  e=sheep[0]; print('SHEEP',e,flush=True); req('equip',item='stone_sword')
  for __ in range(15):
   o=req('observe'); cur=[x for x in o['entities'] if x['id']==e['id']]
   if not cur: break
   e=cur[0]
   if e['distance']<=3.2: req('attack',entityId=e['id']); time.sleep(.7)
   else: req('goto',x=e['position']['x'],y=e['position']['y'],z=e['position']['z'],range=1,timeoutMs=25000)
  for __ in range(10):
   o=req('observe'); items=[x for x in o['entities'] if x['name']=='item' and x['distance']<20]
   if not items: break
   req('goto',x=items[0]['position']['x'],y=items[0]['position']['y'],z=items[0]['position']['z'],range=0,timeoutMs=12000); time.sleep(.3)
 return max(wool(summary()).values())>=3

# exit through door by digging/replacing later
req('equip',item='stone_axe'); req('dig',x=-10,y=118,z=8)
req('goto',x=-10,y=118,z=12,range=1,timeoutMs=30000); summary()
points=[(30,46),(70,46),(70,86),(30,86),(-10,86),(-50,86),(-50,46)]
for x,z in points:
 o=summary(); print('SCOUT',x,z,'time',o['timeOfDay'],'wool',wool(o),flush=True)
 if max(wool(o).values())>=3 or o['timeOfDay']>9500: break
 if hunt_sheep(): break
 for _ in range(6):
  o=req('observe'); px,pz=o['position']['x'],o['position']['z']; dx,dz=x-px,z-pz; dist=(dx*dx+dz*dz)**.5
  if dist<5: break
  step=min(20,dist); req('goto',x=px+dx/dist*step,y=118,z=pz+dz/dist*step,range=2,timeoutMs=60000)
  if hunt_sheep(): break
 if hunt_sheep(): break
# return in stages
for _ in range(6):
 o=summary()
 if abs(o['position']['x']-BASE[0])<25 and abs(o['position']['z']-BASE[2])<25: break
 req('goto',x=BASE[0],y=BASE[1],z=BASE[2]+6,range=2,timeoutMs=90000)
req('goto',x=BASE[0],y=BASE[1],z=BASE[2],range=0,timeoutMs=60000)
req('place',item='spruce_door',x=-10,y=118,z=8)
# logs for charcoal + bed planks if needed
o=summary(); d=inv(o)
if d.get('spruce_log',0)<4:
 req('equip',item='stone_axe'); req('collect',names=['spruce_log'],count=6,maxDistance=48)
 req('goto',x=BASE[0],y=BASE[1],z=BASE[2],range=0,timeoutMs=60000)
req('cook',item='spruce_log',count=2)
req('craft',item='torch',count=2)
for x,y,z in [(-11,120,5),(-9,120,7)]: req('place',item='torch',x=x,y=y,z=z)
o=summary(); w=wool(o); print('FINAL_WOOL',w,flush=True)
for c,n in w.items():
 if n>=3:
  req('craft',item=c+'_bed',count=1); time.sleep(1)
  req('place',item=c+'_bed',x=-9,y=118,z=7); break
summary(); print('SHEEP_DONE',flush=True)
