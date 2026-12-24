from agent_cmd import req, summary
for wp in [(-45,70,64),(-49,68,66)]:
    print("GOTO",wp,req("goto",x=wp[0],y=wp[1],z=wp[2],range=2,timeoutMs=60000),flush=True)
    summary()
print("WATER",req("find",names=["water"],maxDistance=24,count=20),flush=True)
for b in [(-52,67,68),(-53,67,68),(-53,66,67)]:
    print("useOn",b,req("useOn",item="bucket",x=b[0],y=b[1],z=b[2]),flush=True)
    summary()
print("PORTAL4_DONE",flush=True)
