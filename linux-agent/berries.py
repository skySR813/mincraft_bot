from agent_cmd import req, summary
req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000),flush=True)
print(req("place",item="spruce_door",x=-10,y=118,z=8),flush=True)
for x,z in [(-14,24),(-15,36)]:
    print(x,z,req("goto",x=x,y=112,z=z,range=3,timeoutMs=45000),flush=True); summary()
bushes=req("find",names=["sweet_berry_bush"],maxDistance=24) or []
print("bushes",bushes[:10],flush=True)
for b in bushes[:12]:
    print("goto bush",req("goto",x=b["x"],y=b["y"],z=b["z"],range=2,timeoutMs=20000),flush=True)
    print("activate",req("activate",x=b["x"],y=b["y"],z=b["z"]),flush=True)
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item" and e["distance"]<10]
    for e in items:
        p=e["position"]; print(req("goto",x=p["x"],y=p["y"],z=p["z"],range=0,timeoutMs=15000),flush=True)
    inv={}
    for x in summary()["inventory"]: inv[x["name"]]=inv.get(x["name"],0)+x["count"]
    print("berries",inv.get("sweet_berries",0),flush=True)
    if inv.get("sweet_berries",0)>=16: break
summary()
print("BERRIES_DONE",flush=True)
