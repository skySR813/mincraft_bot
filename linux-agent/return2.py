from agent_cmd import req, summary
for x,y,z in [(-16,108,-16),(-14,116,-6),(-10,118,11)]:
    print(x,y,z,req("goto",x=x,y=y,z=z,range=2,timeoutMs=60000),flush=True)
    summary()
print("RETURN_DONE",flush=True)
