from agent_cmd import req, summary
req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000),flush=True)
for x,z in [(20,10),(45,20),(61,38)]:
    print(x,z,req("goto",x=x,y=110,z=z,range=3,timeoutMs=60000),flush=True)
    summary()
for i in range(14):
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item"]
    pil=[e for e in o["entities"] if e["name"]=="pillager"]
    print("items",len(items),"pillager",[round(p["distance"],1) for p in pil],flush=True)
    req("equipBest")
    if pil and pil[0]["distance"]<12:
        print("fight",req("fight",names=["pillager"],timeoutMs=45000,retreatHp=6),flush=True)
    if not items: break
    e=items[0]["position"]
    print(req("goto",x=e["x"],y=e["y"],z=e["z"],range=0,timeoutMs=20000),flush=True)
print(req("equipBest"),flush=True)
summary()
print("RECOVER3_DONE",flush=True)
