from agent_cmd import req, summary
print(req("chest",x=-11,y=118,z=7,take=["sweet_berries","bucket","flint"]),flush=True)
req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000),flush=True)
print("IRON",req("collect",names=["iron_ore"],count=12,maxDistance=48),flush=True); summary()
for wp in [(-15,55),(-40,85),(0,85),(25,55)]:
    print("GOTO",wp,req("goto",x=wp[0],y=112,z=wp[1],range=3,timeoutMs=60000),flush=True)
    print("LAVA",req("find",names=["lava"],maxDistance=64),flush=True)
    summary()
print("RETURN",req("goto",x=-10,y=118,z=11,range=3,timeoutMs=90000),flush=True)
summary()
print("DAY6_DONE",flush=True)
