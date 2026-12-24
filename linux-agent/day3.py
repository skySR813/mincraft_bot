from agent_cmd import req, summary
req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000),flush=True)
print(req("place",item="spruce_door",x=-10,y=118,z=8),flush=True)
# hunt food east
for wp in [(20,6),(45,6),(70,6),(70,35),(45,35),(20,20)]:
    o=summary(); print("WP",wp,o["position"],o["timeOfDay"],flush=True)
    for tries in range(3):
        o=summary(); animals=[e for e in o["entities"] if e["name"] in ("cow","pig","sheep","chicken")]
        print(" animals",[(a["name"],round(a["distance"],1)) for a in animals],flush=True)
        if not animals: break
        print(" fight",req("fight",names=[animals[0]["name"]],timeoutMs=60000,retreatHp=6),flush=True)
    inv={}
    for x in summary()["inventory"]: inv[x["name"]]=inv.get(x["name"],0)+x["count"]
    meat=sum(inv.get(n,0) for n in ["beef","porkchop","mutton","chicken"])
    print(" meat",meat,flush=True)
    if meat>=8: break
    print(req("goto",x=wp[0],y=118,z=wp[1],range=3,timeoutMs=60000),flush=True)
summary()
print("HUNT_DONE",flush=True)
