from agent_cmd import req, summary
for wp in [(-15,35),(-30,55),(-45,60),(-55,75),(-35,90),(-10,90),(15,70)]:
    print("GOTO",wp,req("goto",x=wp[0],y=110,z=wp[1],range=3,timeoutMs=60000),flush=True)
    print("WATER",req("find",names=["water"],maxDistance=64),flush=True)
    print("LAVA",req("find",names=["lava"],maxDistance=64),flush=True)
    summary()
print("WATER_DONE",flush=True)
