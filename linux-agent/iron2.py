from agent_cmd import req, summary
for b in [(8,101,17),(8,100,17),(8,101,16),(8,100,16),(9,101,17),(9,100,17),(9,101,16),(9,100,16)]:
    print("goto",b,req("goto",x=b[0],y=b[1],z=b[2],range=2,timeoutMs=30000),flush=True)
    print("dig",req("dig",x=b[0],y=b[1],z=b[2]),flush=True)
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item" and e["distance"]<12]
    for e in items:
        p=e["position"]; print(req("goto",x=p["x"],y=p["y"],z=p["z"],range=0,timeoutMs=15000),flush=True)
    inv={}
    for x in summary()["inventory"]: inv[x["name"]]=inv.get(x["name"],0)+x["count"]
    print("raw_iron",inv.get("raw_iron",0),flush=True)
    if inv.get("raw_iron",0)>=8: break
print("IRON2_DONE",flush=True)
