from agent_cmd import req, summary
print(req("goto",x=-10,y=118,z=14,range=2,timeoutMs=30000),flush=True)
print(req("collect",names=["spruce_log"],count=4,maxDistance=32),flush=True)
summary()
req("equip",item="spruce_log"); print(req("craft",item="spruce_planks",count=1),flush=True)
req("equip",item="spruce_planks"); print(req("craft",item="stick",count=1),flush=True)
print(req("goto",x=-9,y=118,z=7,range=1,timeoutMs=30000),flush=True)
req("equip",item="spruce_planks"); req("equip",item="stick")
print(req("craft",item="wooden_sword",count=1),flush=True)
print(req("equipBest"),flush=True)
for i in range(16):
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item"]
    hostiles=[e for e in o["entities"] if e["name"] in ("skeleton","spider") and e["distance"]<10]
    print("items",len(items),"hostiles",[(h["name"],round(h["distance"],1)) for h in hostiles],flush=True)
    req("equipBest")
    if hostiles:
        print("fight",req("fight",names=[hostiles[0]["name"]],timeoutMs=45000,retreatHp=6),flush=True)
        continue
    if not items: break
    e=items[0]["position"]
    print(req("goto",x=e["x"],y=e["y"],z=e["z"],range=0,timeoutMs=30000),flush=True)
summary()
print("RECOVER6_DONE",flush=True)
