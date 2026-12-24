from agent_cmd import req,summary
import time,math
BASE=(-10,118,6)
HOSTILE={'zombie','skeleton','creeper','spider','witch','enderman'}
def inv(o):
 d={}
 for i in o['inventory']: d[i['name']]=d.get(i['name'],0)+i['count']
 return d
def wool(o):
 d=inv(o); return {c:d.get(c+'_wool',0) for c in ['white','black','gray','light_gray','brown','pink']}
def done(o): return max(wool(o).values())>=3
def pickup():
 for _ in range(12):
  o=req('observe'); items=[x for x in o['entities'] if x['name']=='item' and x['distance']<20]
  if not items: break
  req('goto',x=items[0]['position']['x'],y=items[0]['position']['y'],z=items[0]['position']['z'],range=0,timeoutMs=12000); time.sleep(.3)
def hunt():
 for _ in range(10):
  o=summary()
  if done(o): return True
  sheep=[e for e in o['entities'] if e['name']=='sheep']
  if not sheep: return False
  e=sheep[0]; print('SHEEP',e,flush=True); req('equip',item='stone_sword')
  for __ in range(20):
   o=req('observe'); cur=[x for x in o['entities'] if x['id']==e['id']]
   if not cur: break
   e=cur[0]
   if e['distance']<=3.2: req('attack',entityId=e['id']); time.sleep(.7)
   else: req('goto',x=e['position']['x'],y=e['position']['y'],z=e['position']['z'],range=1,timeoutMs=25000)
  pickup()
 return done(req('observe'))
def stage(x,z,deadline=10800):
 for _ in range(8):
  o=summary()
  if done(o) or o['timeOfDay']>deadline: return
  if hunt(): return
  px,pz=o['position']['x'],o['position']['z']; dx,dz=x-px,z-pz; dist=math.hypot(dx,dz)
  if dist<5: return
  step=min(20,dist)
  req('goto',x=px+dx/dist*step,y=o['position']['y'],z=pz+dz/dist*step,range=2,timeoutMs=45000)
  o=req('observe')
  if math.hypot(o['position']['x']-px,o['position']['z']-pz)<1:
   req('control',controls={'forward':True,'jump':True,'sprint':True},lookAt={'x':x,'y':o['position']['y'],'z':z},durationMs=3000); time.sleep(4); o=req('observe')
  if o['food']<=12: (req('equip',item='cooked_beef'),req('eat'))
  if hunt(): return

# exit: dig lower door, replace after returning
req('equip',item='stone_axe'); req('dig',x=-10,y=118,z=8)
req('goto',x=-10,y=118,z=12,range=1,timeoutMs=30000); summary()
for x,z in [(-45,115),(-85,115),(-120,75),(-120,35),(-85,-5)]:
 o=summary(); print('SCOUT',x,z,'time',o['timeOfDay'],'wool',wool(o),flush=True)
 if done(o) or o['timeOfDay']>10800: break
 stage(x,z)
 if done(req('observe')): break
# return stages toward just outside door
for _ in range(12):
 o=summary(); px,pz=o['position']['x'],o['position']['z']
 if math.hypot(px+10,pz-12)<6: break
 dx,dz=-10-px,12-pz; dist=math.hypot(dx,dz); step=min(20,dist)
 req('goto',x=px+dx/dist*step,y=o['position']['y'],z=pz+dz/dist*step,range=2,timeoutMs=45000)
 o2=req('observe')
 if math.hypot(o2['position']['x']-px,o2['position']['z']-pz)<1:
  req('control',controls={'forward':True,'jump':True,'sprint':True},lookAt={'x':-10,'y':o2['position']['y'],'z':12},durationMs=3000); time.sleep(4)
 if o['food']<=12: (req('equip',item='cooked_beef'),req('eat'))
req('goto',x=-10,y=118,z=6,range=0,timeoutMs=60000)
req('place',item='spruce_door',x=-10,y=118,z=8)
o=summary(); w=wool(o); print('FINAL_WOOL',w,flush=True)
for c,n in w.items():
 if n>=3:
  # ensure ingredients in hotbar-ish via equip swaps (craft bug workaround)
  req('equip',item=c+'_wool'); req('equip',item='spruce_planks')
  req('craft',item=c+'_bed',count=1); time.sleep(1); summary()
  req('place',item=c+'_bed',x=-9,y=118,z=7); break
summary(); print('SHEEP_NE_DONE',flush=True)
