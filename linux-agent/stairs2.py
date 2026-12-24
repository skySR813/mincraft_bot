from agent_cmd import req, summary
o=summary(); p=o["position"]; x=int(p["x"]//1); y=int(p["y"]//1); z=int(p["z"]//1)
print("start",x,y,z,flush=True)
for step in range(14):
    x-=1; y+=1
    for dy in [0,1,2]:
        print("dig",x,y+dy,z,req("dig",x=x,y=y+dy,z=z),flush=True)
    print("goto",x,y,z,req("goto",x=x,y=y,z=z,range=0,timeoutMs=20000),flush=True)
    summary()
print("goto hut",req("goto",x=-10,y=116,z=14,range=3,timeoutMs=60000),flush=True)
summary()
print("STAIRS2_DONE",flush=True)
