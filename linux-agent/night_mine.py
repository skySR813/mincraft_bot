from agent_cmd import req, summary
import time
summary()
# craft correctly: count = recipe executions
req('craft',item='spruce_planks',count=8)
req('craft',item='stick',count=2)
summary()
# expand a small underground room east/west/north/south at feet level
for x,y,z in [(-15,117,8),(-17,117,8),(-16,117,7),(-16,117,9),(-15,117,7),(-15,117,9),(-17,117,7),(-17,117,9)]:
    req('dig',x=x,y=y,z=z)
summary()
req('goto',x=-15,y=117,z=8,range=0,timeoutMs=20000)
req('craft',item='crafting_table',count=1)
req('place',item='crafting_table',x=-16,y=117,z=8)
req('craft',item='wooden_pickaxe',count=1)
req('craft',item='wooden_axe',count=1)
req('craft',item='wooden_sword',count=1)
summary()
req('equip',item='wooden_pickaxe')
# mine stone/cobble/coal nearby underground/surface safely from shelter area
req('collect',names=['stone','cobblestone','coal_ore','deepslate_coal_ore'],count=36,maxDistance=40)
summary()
o=summary(); inv={i['name']:i['count'] for i in o['inventory']}
if inv.get('cobblestone',0)>=3: req('craft',item='stone_pickaxe',count=1)
if inv.get('cobblestone',0)>=8: req('craft',item='furnace',count=1)
req('goto',x=-15,y=117,z=8,range=1,timeoutMs=30000)
req('place',item='furnace',x=-17,y=117,z=8)
# charcoal if no coal
o=summary(); inv={i['name']:i['count'] for i in o['inventory']}
if not inv.get('coal') and not inv.get('charcoal') and inv.get('spruce_log'):
    req('cook',item='spruce_log',count=2)
o=summary(); inv={i['name']:i['count'] for i in o['inventory']}
if inv.get('coal') or inv.get('charcoal'): req('craft',item='torch',count=2)
summary()
# wait until morning inside shelter
while True:
    o=summary()
    if o['timeOfDay']<12000: break
    time.sleep(20)
print('MORNING',flush=True)
