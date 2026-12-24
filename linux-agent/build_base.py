from agent_cmd import req, summary
import time
BASE=(-10,118,6)
summary(); req('goto',x=BASE[0],y=BASE[1],z=BASE[2],range=1,timeoutMs=60000); summary()
# materials
req('craft',item='spruce_planks',count=16); time.sleep(1); summary()
req('craft',item='crafting_table',count=1); time.sleep(1)
req('place',item='crafting_table',x=-11,y=118,z=5)
req('goto',x=-10,y=118,z=6,range=0,timeoutMs=20000)
for item in ['stone_pickaxe','stone_axe','stone_sword','furnace','chest','spruce_door']:
    req('craft',item=item,count=1); time.sleep(1); summary()
# clear footprint
for dx in range(-2,3):
 for dz in range(-2,3):
  for dy in range(0,3):
   req('dig',x=BASE[0]+dx,y=BASE[1]+dy,z=BASE[2]+dz)
# walls cobblestone 3 high, doorway +z center
for level in range(3):
 for dx in range(-2,3):
  for dz in range(-2,3):
   if max(abs(dx),abs(dz))!=2: continue
   if dz==2 and dx==0 and level<2: continue
   x,y,z=BASE[0]+dx,BASE[1]+level,BASE[2]+dz
   req('goto',x=x,y=y,z=z,range=2,timeoutMs=20000)
   req('place',item='cobblestone',x=x,y=y,z=z)
 summary()
# roof planks: edge first then center rows
roof=[(dx,dz) for dx in range(-2,3) for dz in range(-2,3)]
roof.sort(key=lambda p:-max(abs(p[0]),abs(p[1])))
for dx,dz in roof:
 x,y,z=BASE[0]+dx,BASE[1]+3,BASE[2]+dz
 req('goto',x=x,y=BASE[1],z=z,range=2,timeoutMs=20000)
 req('place',item='spruce_planks',x=x,y=y,z=z)
summary()
# door from outside
req('goto',x=BASE[0],y=BASE[1],z=BASE[2]+4,range=0,timeoutMs=30000)
req('place',item='spruce_door',x=BASE[0],y=BASE[1],z=BASE[2]+2)
# enter and furnish
req('goto',x=BASE[0],y=BASE[1],z=BASE[2],range=0,timeoutMs=30000)
# move table inside: dig temporary table, pickup, place corner
req('collect',names=['crafting_table'],count=1,maxDistance=16)
req('place',item='crafting_table',x=-11,y=118,z=5)
req('place',item='furnace',x=-9,y=118,z=5)
req('place',item='chest',x=-11,y=118,z=7)
summary()
print('BASE_BUILT',BASE,flush=True)
