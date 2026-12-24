from agent_cmd import req, summary
for wp in [(-46,90,64),(-48,78,64),(-49,70,65)]:
    print("GOTO",wp,req("goto",x=wp[0],y=wp[1],z=wp[2],range=3,timeoutMs=60000),flush=True)
    summary()
print("LAVA",req("find",names=["lava"],maxDistance=48),flush=True)
print("WATER",req("find",names=["water"],maxDistance=48),flush=True)
print("OBSIDIAN",req("find",names=["obsidian"],maxDistance=48),flush=True)
print("PORTAL2_DONE",flush=True)
