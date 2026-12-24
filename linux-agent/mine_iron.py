from agent_cmd import req, summary
import time
req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000),flush=True)
print(req("place",item="spruce_door",x=-10,y=118,z=8),flush=True)
summary()
print("COLLECT_IRON",req("collect",names=["iron_ore"],count=24,maxDistance=64),flush=True)
summary()
print("COLLECT_COAL",req("collect",names=["coal_ore"],count=12,maxDistance=48),flush=True)
summary()
print("COLLECT_GRAVEL",req("collect",names=["gravel"],count=16,maxDistance=48),flush=True)
summary()
print("DONE",flush=True)
