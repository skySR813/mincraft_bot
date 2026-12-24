from agent_cmd import req, summary
req("equip",item="sweet_berries")
for i in range(4): print(req("eat"),flush=True)
summary()
print(req("goto",x=0,y=112,z=20,range=3,timeoutMs=45000),flush=True)
summary()
print(req("find",names=["iron_ore"],maxDistance=24),flush=True)
for b in [(1,111,17),(0,111,23),(0,110,23),(1,111,23)]:
    print("goto",b,req("goto",x=b[0],y=b[1],z=b[2],range=2,timeoutMs=30000),flush=True)
    print("dig",req("dig",x=b[0],y=b[1],z=b[2]),flush=True)
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item" and e["distance"]<12]
    for e in items:
        p=e["position"]; print(req("goto",x=p["x"],y=p["y"],z=p["z"],range=0,timeoutMs=15000),flush=True)
    inv={}
    for x in summary()["inventory"]: inv[x["name"]]=inv.get(x["name"],0)+x["count"]
    print("raw_iron",inv.get("raw_iron",0),flush=True)
    if inv.get("raw_iron",0)>=4: break
print("RETURN",req("goto",x=-10,y=118,z=11,range=3,timeoutMs=60000),flush=True)
summary()
print("IRON1_DONE",flush=True)
