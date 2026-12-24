from agent_cmd import req, summary
for step in range(16):
    o=summary(); p=o["position"]; bx,by,bz=int(p["x"]//1),int(p["y"]//1),int(p["z"]//1)
    print("STEP",step,bx,by,bz,o["timeOfDay"],flush=True)
    if bx<=-2 and by>=116: break
    # dig west head blocks at next level
    for dy in [2,1]:
        req("dig",x=bx-1,y=by+dy,z=bz)
    r=req("goto",x=bx-1,y=by+1,z=bz,range=0,timeoutMs=12000)
    print(" goto",r,flush=True)
    o2=summary()
    if abs(o2["position"]["x"]-p["x"])<0.3 and o2["position"]["y"]<=p["y"]+0.3:
        # dig west same level and move flat
        for dy in [1,0]:
            req("dig",x=bx-1,y=by+dy,z=bz)
        print(" flat",req("goto",x=bx-1,y=by,z=bz,range=0,timeoutMs=12000),flush=True)
summary()
print("STAIRS_DONE",flush=True)
