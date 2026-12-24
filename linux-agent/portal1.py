from agent_cmd import req, summary
req("equip",item="sweet_berries")
for i in range(2): print(req("eat"),flush=True)
for wp in [(-15,35),(-30,55),(-44,65)]:
    print("GOTO",wp,req("goto",x=wp[0],y=110,z=wp[1],range=3,timeoutMs=60000),flush=True)
    summary()
print("LAVA",req("find",names=["lava"],maxDistance=64),flush=True)
print("WATER",req("find",names=["water"],maxDistance=64),flush=True)
print("PORTAL1_DONE",flush=True)
