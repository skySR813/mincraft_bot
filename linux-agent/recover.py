from agent_cmd import req, summary
import time
req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000),flush=True)
for x,y,z in [(-16,114,-6),(-20,108,-16),(-23,102,-26)]:
    print(x,y,z,req("goto",x=x,y=y,z=z,range=1,timeoutMs=45000),flush=True)
    summary()
for i in range(10):
    o=summary(); items=[e for e in o["entities"] if e["name"]=="item"]
    print("items",len(items),flush=True)
    if not items: break
    e=items[0]["position"]
    print(req("goto",x=e["x"],y=e["y"],z=e["z"],range=0,timeoutMs=20000),flush=True)
summary()
print("RECOVER_DONE",flush=True)
