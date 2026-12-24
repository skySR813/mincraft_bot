from agent_cmd import req, summary
print(req("goto",x=-10,y=118,z=14,range=2,timeoutMs=30000),flush=True)
for wp in [(-14,24),(-15,36)]:
    print(wp,req("goto",x=wp[0],y=112,z=wp[1],range=3,timeoutMs=45000),flush=True); summary()
bushes=req("find",names=["sweet_berry_bush"],maxDistance=24) or []
for b in bushes[:14]:
    print("bush",b,req("goto",x=b["x"],y=b["y"],z=b["z"],range=2,timeoutMs=20000),flush=True)
    print("activate",req("activate",x=b["x"],y=b["y"],z=b["z"]),flush=True)
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item" and e["distance"]<8]
    for e in items:
        p=e["position"]; print(req("goto",x=p["x"],y=p["y"],z=p["z"],range=1,timeoutMs=12000),flush=True)
    inv={}
    for x in summary()["inventory"]: inv[x["name"]]=inv.get(x["name"],0)+x["count"]
    print("berries",inv.get("sweet_berries",0),flush=True)
    if inv.get("sweet_berries",0)>=20: break
print("RETURN",req("goto",x=-10,y=116,z=14,range=3,timeoutMs=60000),flush=True)
summary()
print("BERRIES2_DONE",flush=True)
