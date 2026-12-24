from agent_cmd import req, summary
for wp in [(-15,35),(-30,55),(-43,64),(-47,90,64)]:
    y=wp[2] if len(wp)>2 else 110
    print("GOTO",wp,req("goto",x=wp[0],y=y,z=wp[1],range=3,timeoutMs=60000),flush=True)
    summary()
print("LAVA",req("find",names=["lava"],maxDistance=32),flush=True)
for b in [(-50,96,67),(-51,96,67),(-51,95,68)]:
    print("useOn",b,req("useOn",item="bucket",x=b[0],y=b[1],z=b[2]),flush=True)
    summary()
print("PORTAL3_DONE",flush=True)
