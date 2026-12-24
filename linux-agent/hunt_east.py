from agent_cmd import req,summary
import time,math
def go(tx,tz):
 for i in range(6):
  o=req("observe")
  if not o: time.sleep(2); continue
  px,pz=o["position"]["x"],o["position"]["z"]; d=math.hypot(tx-px,tz-pz)
  if d<3: break
  step=min(16,d); req("goto",x=px+(tx-px)/d*step,y=o["position"]["y"],z=pz+(tz-pz)/d*step,range=2,timeoutMs=40000)
  o2=req("observe")
  if o2 and math.hypot(o2["position"]["x"]-px,o2["position"]["z"]-pz)<1:
   req("control",controls={"forward":True,"jump":True,"sprint":True},lookAt={"x":tx,"y":o2["position"]["y"],"z":tz},durationMs=3000); time.sleep(4)
  summary()
def hunt(names,maxn):
 req("equip",item="stone_sword"); got=0
 for i in range(30):
  o=req("observe")
  if not o or o["timeOfDay"]>9500: break
  prey=[e for e in o["entities"] if e["name"] in names]
  if not prey: break
  e=prey[0]; print("PREY",e,flush=True)
  if e["distance"]>3:
   req("goto",x=e["position"]["x"],y=e["position"]["y"],z=e["position"]["z"],range=1,timeoutMs=30000)
  else:
   req("attack",entityId=e["id"]); time.sleep(0.7); got+=1
  summary()
  if got>=maxn*4: break
 for i in range(8):
  o=req("observe"); items=[e for e in o["entities"] if e["name"]=="item" and e["distance"]<15]
  if not items: break
  e=items[0]; req("goto",x=e["position"]["x"],y=e["position"]["y"],z=e["position"]["z"],range=0,timeoutMs=20000); summary()
summary()
req("dig",x=-10,y=118,z=8)
go(10,6); hunt(["pig","cow","sheep","chicken"],6)
go(40,6); hunt(["pig","cow","sheep","chicken"],6)
go(70,6); hunt(["pig","cow","sheep","chicken"],6)
go(70,40); hunt(["sheep","pig","cow"],6)
go(40,40); hunt(["sheep","pig","cow"],6)
go(10,20); go(-10,12)
req("goto",x=-10,y=118,z=6,range=0,timeoutMs=40000); req("place",item="spruce_door",x=-10,y=118,z=8); summary()
