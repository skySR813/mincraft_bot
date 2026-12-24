from agent_cmd import req, summary
req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000),flush=True)
for x,z in [(20,10),(45,20),(65,34)]:
    print(x,z,req("goto",x=x,y=118,z=z,range=3,timeoutMs=60000),flush=True)
    summary()
for i in range(12):
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item"]
    print("items",len(items),flush=True)
    if not items: break
    e=items[0]["position"]
    print(req("goto",x=e["x"],y=e["y"],z=e["z"],range=0,timeoutMs=20000),flush=True)
print(req("equipBest"),flush=True)
summary()
print("RECOVER2_DONE",flush=True)
