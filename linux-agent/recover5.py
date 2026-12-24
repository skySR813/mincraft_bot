from agent_cmd import req, summary
for i in range(16):
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item"]
    print("items",len(items),[(e["name"],round(e["distance"],1)) for e in o["entities"][:5]],flush=True)
    req("equipBest")
    if not items: break
    e=items[0]["position"]
    print(req("goto",x=e["x"],y=e["y"],z=e["z"],range=0,timeoutMs=30000),flush=True)
print(req("equipBest"),flush=True)
summary()
print("RECOVER5_DONE",flush=True)
