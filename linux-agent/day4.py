from agent_cmd import req, summary
def exit_hut():
    req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
    print(req("goto",x=-10,y=118,z=11,range=1,timeoutMs=20000),flush=True)
    print(req("place",item="spruce_door",x=-10,y=118,z=8),flush=True)
def enter_hut():
    req("dig",x=-10,y=118,z=8); req("dig",x=-10,y=119,z=8)
    print(req("goto",x=-10,y=118,z=6,range=1,timeoutMs=20000),flush=True)
    print(req("place",item="spruce_door",x=-10,y=118,z=8),flush=True)
exit_hut()
print("STONE",req("collect",names=["stone"],count=20,maxDistance=32),flush=True); summary()
print(req("goto",x=-10,y=118,z=11,range=2,timeoutMs=45000),flush=True)
enter_hut()
req("equip",item="cobblestone"); req("equip",item="stick")
for item in ["stone_pickaxe","stone_sword","stone_axe"]:
    print(item,req("craft",item=item,count=1),flush=True)
print(req("equipBest"),flush=True); summary()
exit_hut()
print("IRON",req("collect",names=["iron_ore"],count=12,maxDistance=48),flush=True); summary()
print("GRAVEL",req("collect",names=["gravel"],count=24,maxDistance=48),flush=True); summary()
print("RETURN",req("goto",x=-10,y=118,z=11,range=2,timeoutMs=60000),flush=True); summary()
print("DAY4_DONE",flush=True)
