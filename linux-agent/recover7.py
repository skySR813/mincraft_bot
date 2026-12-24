from agent_cmd import req, summary
for wp in [(-30,55),(-38,85)]:
    print("GOTO",wp,req("goto",x=wp[0],y=100,z=wp[1],range=3,timeoutMs=60000),flush=True)
    summary()
for i in range(16):
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item"]
    print("items",len(items),flush=True)
    req("equipBest")
    if not items: break
    e=items[0]["position"]
    print(req("goto",x=e["x"],y=e["y"],z=e["z"],range=0,timeoutMs=30000),flush=True)
summary()
print("RECOVER7_DONE",flush=True)
