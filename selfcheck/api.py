import json,socket,sys,time,threading,math,os
from pathlib import Path
env={}
for line in Path.home().joinpath('mc-ros-prototype/linux-agent/agent.env').read_text().splitlines():
    if '=' in line:
        k,v=line.split('=',1);env[k]=v
PORT=int(os.environ.get('SELFCHECK_AGENT_PORT','3211'))
def req(cmd,**kw):
    s=socket.create_connection(('127.0.0.1',PORT),timeout=300);f=s.makefile('rw',encoding='utf-8',newline='\n');f.readline()
    f.write(json.dumps({'id':1,'token':env['AGENT_TOKEN'],'cmd':cmd,**kw})+'\n');f.flush()
    r=json.loads(f.readline());s.close()
    if not r.get('ok'): raise RuntimeError(str(r.get('error')))
    return r.get('result')
def light(o=None):
    o=o or req('observe');p=o['position']
    return {'pos':[round(p['x'],2),round(p['y'],2),round(p['z'],2)],'hp':o.get('health'),'food':o.get('food'),'ground':o.get('onGround'),'feet':o.get('feetBlock'),'head':o.get('headBlock')}
def goto_monitor(name,x,y,z,timeout=90):
    start=time.time();result={}
    def run():
        try: result['value']=req('goto',x=x,y=y,z=z,range=0.7,timeoutMs=int(timeout*1000))
        except Exception as e: result['error']=str(e)
    th=threading.Thread(target=run,daemon=True);th.start()
    samples=[];minhp=99;minfood=99;stall=0;maxstall=0;last=None
    while th.is_alive() and time.time()-start<timeout+10:
        try:
            o=light();samples.append(o);minhp=min(minhp,o['hp'] or 99);minfood=min(minfood,o['food'] or 99)
            if last:
                d=math.hypot(o['pos'][0]-last[0],o['pos'][2]-last[2]);dy=abs(o['pos'][1]-last[1])
                if d<0.2 and dy<0.2: stall+=1;maxstall=max(maxstall,stall)
                else: stall=0
            last=o['pos']
        except Exception as e: samples.append({'error':str(e)})
        time.sleep(1)
    th.join(2);end=light();dist=math.hypot(end['pos'][0]-x,end['pos'][2]-z)
    print(json.dumps({'test':name,'ok':dist<=1.6 and abs(end['pos'][1]-y)<=1.6,'sec':round(time.time()-start,1),'end':end,'distXZ':round(dist,2),'minHp':minhp,'minFood':minfood,'maxStallSec':maxstall,'goto':result,'samples':samples[::5]},ensure_ascii=False))
def blocks():
    checks=[]
    for y in range(1,31): checks.append((100,y,100,'bubble_column'))
    checks.append((100,0,100,'soul_sand'))
    for y in range(1,31): checks.append((106,y,100,'water'))
    for y in range(1,31): checks.append((112,y,100,'ladder'))
    for y in range(1,32): checks.append((112,y,99,'stone'))
    bad=[]
    for x,y,z,exp in checks:
        b=req('block',x=x,y=y,z=z)
        if b.get('name')!=exp: bad.append({'xyz':[x,y,z],'expected':exp,'actual':b.get('name')})
    print(json.dumps({'checked':len(checks),'bad':bad},ensure_ascii=False))
def goal_monitor(name,x,y,z,timeout=90):
    start=time.time();req('setGoal',type='goto',x=x,y=y,z=z,range=0.7,timeoutMs=int(timeout*1000),force=True)
    samples=[];minhp=99;minfood=99;stall=0;maxstall=0;last=None;ok=False
    while time.time()-start<timeout:
        o=light();samples.append(o);minhp=min(minhp,o['hp'] or 99);minfood=min(minfood,o['food'] or 99)
        if math.hypot(o['pos'][0]-x,o['pos'][2]-z)<=1.6 and abs(o['pos'][1]-y)<=1.6:
            ok=True;break
        if last:
            d=math.hypot(o['pos'][0]-last[0],o['pos'][2]-last[2]);dy=abs(o['pos'][1]-last[1])
            if d<0.2 and dy<0.2: stall+=1;maxstall=max(maxstall,stall)
            else: stall=0
        last=o['pos'];time.sleep(1)
    end=light();dist=math.hypot(end['pos'][0]-x,end['pos'][2]-z)
    print(json.dumps({'test':name,'ok':ok,'sec':round(time.time()-start,1),'end':end,'distXZ':round(dist,2),'minHp':minhp,'minFood':minfood,'maxStallSec':maxstall,'samples':samples[::5]},ensure_ascii=False))
    try:req('clearGoal')
    except Exception:pass

def dig_monitor(timeout=600):
    import subprocess
    start=time.time();print('dig-start',light(),flush=True)
    print('runSkill',req('runSkill',skill='chunk_dig',params={'chunkX':20,'chunkZ':10,'yTop':12,'yBottom':9,'maxBlocks':10000,'chest':None,'reset':True,'force':True,'timeoutMs':3600000}),flush=True)
    state_path=Path.home()/'mc-selfcheck-20261223/agent-run/chunk_dig_state.json'
    minhp=99;minfood=99;last_progress=time.time();last_key=None;max_noprogress=0;fell=False;fall_at=None;fall_dug=None;recovered=False;death=False;last=None
    while time.time()-start<timeout:
        try: st=json.loads(state_path.read_text())
        except Exception: st={}
        o=light();minhp=min(minhp,o['hp'] or 99);minfood=min(minfood,o['food'] or 99)
        if last and math.hypot(o['pos'][0]-last[0],o['pos'][2]-last[2])>50: death=True
        last=o['pos']
        key=(st.get('dug'),round(o['pos'][0],1),round(o['pos'][1],1),round(o['pos'][2],1))
        if key!=last_key: last_key=key;last_progress=time.time()
        else: max_noprogress=max(max_noprogress,time.time()-last_progress)
        elapsed=int(time.time()-start)
        if elapsed%15<5: print(json.dumps({'t':elapsed,'state':{k:st.get(k) for k in ['yTop','yBottom','nextIndex','dug','skipped','complete','missed']},'obs':o},ensure_ascii=False),flush=True)
        if not fell and (st.get('dug') or 0)>=256:
            fell=True;fall_at=time.time();fall_dug=st.get('dug')
            subprocess.run([str(Path.home()/'mc-selfcheck-20261223/paper/mc-console.sh'),'tp HelperBot 326.5 2 166.5'],check=False)
            print(json.dumps({'fall-simulated':True,'t':elapsed,'dug':fall_dug,'from':o},ensure_ascii=False),flush=True)
        if fell and not recovered and ((st.get('dug') or 0)>=fall_dug+32 or o['pos'][1]>=9):
            recovered=True;print(json.dumps({'recovered':True,'afterSec':round(time.time()-fall_at,1),'dug':st.get('dug'),'obs':o},ensure_ascii=False),flush=True)
        if st.get('complete') or (st.get('yTop') is not None and st.get('yTop')<12):
            break
        time.sleep(5)
    try:req('setMemory',memory={'chunkDigAuto':False})
    except Exception as e:print('setMemory error',e)
    try:req('stop')
    except Exception as e:print('stop error',e)
    try: st=json.loads(state_path.read_text())
    except Exception: st={}
    print(json.dumps({'dig-result':True,'sec':round(time.time()-start,1),'state':st,'end':light(),'minHp':minhp,'minFood':minfood,'maxNoProgressSec':round(max_noprogress,1),'fallSimulated':fell,'fallDug':fall_dug,'recovered':recovered,'deathOrTeleportJump':death},ensure_ascii=False),flush=True)

if __name__=='__main__':
    c=sys.argv[1]
    if c=='observe': print(json.dumps(light(),ensure_ascii=False))
    elif c=='goto': goto_monitor(sys.argv[2],float(sys.argv[3]),float(sys.argv[4]),float(sys.argv[5]),float(sys.argv[6]) if len(sys.argv)>6 else 90)
    elif c=='blocks': blocks()
    elif c=='block': print(req('block',x=int(sys.argv[2]),y=int(sys.argv[3]),z=int(sys.argv[4])))
    elif c=='goal': goal_monitor(sys.argv[2],float(sys.argv[3]),float(sys.argv[4]),float(sys.argv[5]),float(sys.argv[6]) if len(sys.argv)>6 else 90)
    elif c=='dig': dig_monitor(float(sys.argv[2]) if len(sys.argv)>2 else 600)
    elif c=='quit': print(req('quit'))
    elif c=='stop': print(req('stop'))
    elif c=='metrics': print(json.dumps(req('optMetrics'),ensure_ascii=False))
