from agent_cmd import req, summary
import time
# exit hut: dig door halves, go out, replace door
req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000))
summary()
print(req("place",item="spruce_door",x=-10,y=118,z=8))
summary()
