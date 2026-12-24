from agent_cmd import req, summary
for wp in [(-35,85),(-45,70),(-48,64)]:
    print("GOTO",wp,req("goto",x=wp[0],y=105,z=wp[1],range=3,timeoutMs=60000),flush=True)
    summary()
print("OBSIDIAN",req("find",names=["obsidian"],maxDistance=64),flush=True)
print("WATER",req("find",names=["water"],maxDistance=64),flush=True)
print("LAVA",req("find",names=["lava"],maxDistance=64),flush=True)
print("LAVA1_DONE",flush=True)
