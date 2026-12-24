from agent_cmd import req, summary
for wp in [(-52,65,64),(-45,70,64),(-44,90,64),(-41,109,64)]:
    print("GOTO",wp,req("goto",x=wp[0],y=wp[1],z=wp[2],range=3,timeoutMs=60000),flush=True)
    summary()
print("ESCAPE1_DONE",flush=True)
