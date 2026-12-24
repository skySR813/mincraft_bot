from agent_cmd import req
import time, sys
def state():
 o=req('observe')
 if o: print('STATE',o.get('position'),o.get('health'),o.get('food'),o.get('timeOfDay'),o.get('inventory'),flush=True)
 return o
def run(skill,params=None,timeout=300):
 r=req('runSkill',skill=skill,params=params or {})
 print('RUN',skill,r,flush=True)
 sid=None
 if isinstance(r,dict):
  sid=(r.get('skill') or {}).get('id') or r.get('id')
 if sid is None: return r
 t=time.time(); s=None
 while time.time()-t<timeout:
  time.sleep(10)
  s=req('skillStatus',skillId=sid)
  sk=(s or {}).get('skill') if isinstance(s,dict) else None
  print('POLL',skill,sk,flush=True)
  if sk and sk.get('status') in ('succeeded','failed','cancelled'): break
 state(); return s
if __name__=='__main__':
 for spec in sys.argv[1:]:
  parts=spec.split(':')
  skill=parts[0]; params={}
  if len(parts)>1 and parts[1]: params={'count':int(parts[1])}
  run(skill,params,300)
