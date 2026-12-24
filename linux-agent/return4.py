from agent_cmd import req, summary
for wp in [(-30,55),(-15,35),(-10,14)]:
    print("GOTO",wp,req("goto",x=wp[0],y=112,z=wp[1],range=3,timeoutMs=60000),flush=True)
    summary()
print(req("goto",x=-9,y=118,z=7,range=1,timeoutMs=40000),flush=True)
summary()
print("RETURN4_DONE",flush=True)
