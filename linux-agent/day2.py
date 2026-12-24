from agent_cmd import req, summary
print(req("goto",x=-10,y=118,z=11,range=2,timeoutMs=40000),flush=True); summary()
print("IRON",req("collect",names=["iron_ore"],count=10,maxDistance=48),flush=True); summary()
print("GRAVEL",req("collect",names=["gravel"],count=20,maxDistance=48),flush=True); summary()
print("RETURN",req("goto",x=-10,y=118,z=11,range=2,timeoutMs=60000),flush=True); summary()
print("DAY2_DONE",flush=True)
