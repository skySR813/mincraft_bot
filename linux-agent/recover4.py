from agent_cmd import req, summary
for x,y,z in [(30,118,20),(50,110,30),(61,100,38)]:
    print(x,y,z,req("goto",x=x,y=y,z=z,range=2,timeoutMs=60000),flush=True)
    summary()
for i in range(14):
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item" and e["distance"]<20]
    print("items",len(items),flush=True)
    req("equipBest")
    if not items: break
    e=items[0]["position"]
    print(req("goto",x=e["x"],y=e["y"],z=e["z"],range=0,timeoutMs=20000),flush=True)
print(req("equipBest"),flush=True)
o=summary(); print(o.get("equipment"),flush=True)
print("RECOVER4_DONE",flush=True)
