import json,socket,sys
from pathlib import Path
env={}
for line in Path(__file__).with_name('agent.env').read_text().splitlines():
 if '=' in line:
  k,v=line.split('=',1);env[k]=v
s=socket.create_connection(('127.0.0.1',3210),timeout=300);f=s.makefile('rw',encoding='utf-8',newline='\n');f.readline();seq=0
def req(cmd,**kw):
 global seq;seq+=1;f.write(json.dumps({'id':seq,'token':env['AGENT_TOKEN'],'cmd':cmd,**kw})+'\n');f.flush();r=json.loads(f.readline())
 if cmd!='observe': print(cmd,kw,r.get('ok'),str(r.get('result') or r.get('error'))[:240],flush=True)
 return r.get('result')
def summary(o=None):
 o=o or req('observe'); print('SUMMARY',o['position'],'hp',o['health'],'food',o['food'],'time',o['timeOfDay'],'inv',o['inventory'],'entities',[(e['name'],round(e['distance'],1)) for e in o['entities'][:10]],flush=True);return o
if __name__=='__main__':
 summary()
