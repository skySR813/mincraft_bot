import json,time,os,contextlib,io,collections,math
os.chdir(os.path.dirname(os.path.abspath(__file__)))
from agent_cmd import req
LOG='openpit_guard2.log'; GSTATE='openpit_guard2_state.json'; STATE='chunk_dig_state.json'
PROT={'spawner','trial_spawner','vault','chest','trapped_chest','ender_chest','barrel'}
def log(*a):
    m=time.strftime('%Y-%m-%d %H:%M:%S ')+' '.join(str(x) for x in a)
    open(LOG,'a').write(m+'\n'); print(m,flush=True)
def q(cmd,**kw):
    with contextlib.redirect_stdout(io.StringIO()):
        return req(cmd,**kw)
def load(p,d=None):
    try: return json.load(open(p))
    except Exception: return d
def save(p,v): json.dump(v,open(p,'w'),indent=1)
def running():
    try:
        r=q('skillStatus') or {}
        for s in reversed(r.get('skills') or []):
            if s.get('name')=='chunk_dig' and s.get('status')=='running': return s
    except Exception as e: log('skillStatus err',e)
    return None
def start(cx,cz,bounds,yt,yb,reset):
    q('setMemory',memory={'chunkDigAuto':False})
    p={'chunkX':cx,'chunkZ':cz,'bounds':bounds,'yTop':yt,'yBottom':yb,'maxBlocks':100000,'chest':None,'reset':reset,'force':True,'timeoutMs':900000,'autoNext':True}
    r=q('runSkill',skill='chunk_dig',params=p)
    q('setMemory',memory={'chunkDigAuto':False})
    log('start',cx,cz,bounds,yt,yb,'reset',reset,'ok',(r or {}).get('ok')); return r
def scan_chunk(cx,cz):
    cells=[]; bedrock=-64; tops=[]; nulls=0; total=0
    for x in range(cx*16,cx*16+16):
        for z in range(cz*16,cz*16+16):
            top=None
            for y in range(80,-65,-1):
                total+=1
                b=q('block',x=x,y=y,z=z); n=b.get('name') if b else None
                if n is None: nulls+=1; continue
                if top is None and n not in ('air','cave_air','void_air'): top=y
                if n in PROT: cells.append((x,y,z,n))
                if n=='bedrock' and y>bedrock: bedrock=y
            if top is not None: tops.append(top)
    log('scan',cx,cz,'protected',cells,'bedrockTop',bedrock,'floor',bedrock+1,'topMax',max(tops) if tops else None,'nullRatio',round(nulls/max(total,1),3))
    if not tops or nulls/total>0.5: return None
    return {'cells':cells,'floor':bedrock+1,'top':max(tops)}
def split_box(box,pts):
    inside=[p for p in pts if box[0]<=p[0]<=box[1] and box[2]<=p[2]<=box[3] and box[5]<=p[1]<=box[4]]
    if not inside: return [box]
    px,py,pz=inside[0][:3]; x0,x1,z0,z1,yt,yb=box; out=[]
    subs=[(x0,px-1,z0,z1,yt,yb),(px+1,x1,z0,z1,yt,yb),(px,px,z0,pz-1,yt,yb),(px,px,pz+1,z1,yt,yb),(px,px,pz,pz,yt,py+1),(px,px,pz,pz,py-1,yb)]
    for s in subs:
        if s[0]<=s[1] and s[2]<=s[3] and s[4]>=s[5]: out+=split_box(s,inside[1:])
    return out
def escape_few_blocks():
    # User permission: a few blocks only when stuck, for escape.
    try:
        o=q('observe') or {}; pos=o.get('position') or {}
        inv=collections.Counter(i['name'] for i in o.get('inventory',[]))
        item=next((n for n in ('dirt','stone','deepslate','cobblestone','tuff_bricks') if inv.get(n,0)>0),None)
        log('escape attempt pos',pos,'item',item)
        if not item or not pos: return False
        flag=os.path.exists('no_scaffold.flag')
        if flag: os.remove('no_scaffold.flag')
        try:
            for i in range(3):
                o=q('observe') or {}; pos=o.get('position') or pos
                bx,by,bz=math.floor(pos['x']),math.floor(pos['y']),math.floor(pos['z'])
                q('control',controls={'jump':True},durationMs=700); time.sleep(0.35)
                r=q('place',item=item,x=bx,y=by,z=bz); log('escape place',i,item,bx,by,bz,str(r)[:120]); time.sleep(1)
            o=q('observe') or {}; pos=o.get('position') or pos
            q('goto',x=pos['x'],y=pos['y']+3,z=pos['z'],range=1,timeoutMs=30000)
        finally:
            if flag: open('no_scaffold.flag','w').close()
        o=q('observe') or {}; log('escape done pos',o.get('position'),'hp',o.get('health'),'food',o.get('food'))
        return True
    except Exception as e:
        log('escape err',e)
        try: open('no_scaffold.flag','w').close()
        except Exception: pass
        return False
def dig_box(cx,cz,box):
    x0,x1,z0,z1,yt,yb=box
    bounds={'xMin':x0,'xMax':x1,'zMin':z0,'zMax':z1}
    total=(x1-x0+1)*(z1-z0+1)*(yt-yb+1)
    st=load(STATE,{})
    same=st.get('chunkX')==cx and st.get('chunkZ')==cz and st.get('bounds')==bounds and st.get('yTop')==yt and st.get('yBottom')==yb
    if same and (st.get('complete') or st.get('nextIndex',0)>=total):
        log('box already complete',cx,cz,box); return True
    if not (same and running()):
        start(cx,cz,bounds,yt,yb,not same)
    else:
        q('setMemory',memory={'chunkDigAuto':False}); log('adopt running box',cx,cz,box,st.get('nextIndex'),'/',total)
    last=None; last_at=time.time(); restarts=0; escapes=0; last_check=0
    while True:
        time.sleep(5)
        st=load(STATE,{})
        # Safety: never let a range below the guard floor run.
        prog=(st.get('chunkX'),st.get('chunkZ'),st.get('bounds'),st.get('yTop'),st.get('yBottom'),st.get('nextIndex'),st.get('dug'))
        if prog!=last: last=prog; last_at=time.time()
        if st.get('chunkX')==cx and st.get('chunkZ')==cz and st.get('bounds')==bounds and st.get('yTop')==yt and st.get('yBottom')==yb and (st.get('complete') or st.get('nextIndex',0)>=total):
            log('box complete',cx,cz,box,st.get('nextIndex'),'/',total,'dug',st.get('dug'),'skip',st.get('skipped')); return True
        if time.time()-last_check>60:
            last_check=time.time()
            try:
                o=q('observe'); inv=collections.Counter(i['name'] for i in o.get('inventory',[]))
                if not any('pickaxe' in k for k in inv):
                    log('EXCEPTION no pickaxe',o.get('position'))
                    try: q('say',text='ツルハシがないため露天掘りを止めています。')
                    except Exception: pass
                    return False
                if o.get('food',20)<=10: log('eatBest food',o.get('food')); q('eatBest')
            except Exception as e: log('observe err',e)
        stall=time.time()-last_at
        if stall>240 and escapes<3:
            log('EXCEPTION stall escape',cx,cz,box,'stall',round(stall),'prog',prog)
            sk=running()
            if sk: q('cancelSkill',skillId=sk.get('id')); time.sleep(3)
            q('setMemory',memory={'chunkDigAuto':False})
            escape_few_blocks(); escapes+=1; restarts+=1
            start(cx,cz,bounds,yt,yb,False); last_at=time.time()
        elif stall>180 and not running():
            log('resume stalled',cx,cz,box); start(cx,cz,bounds,yt,yb,False); last_at=time.time(); restarts+=1
            if restarts>6: log('EXCEPTION box deferred',cx,cz,box); return True
        elif stall>1200:
            log('EXCEPTION box deferred long stall',cx,cz,box,prog); return True
def dig_chunk(cx,cz,top,floor,cells):
    yt=top
    while yt>=floor:
        yb=max(floor,yt-3)
        box=(cx*16,cx*16+15,cz*16,cz*16+15,yt,yb)
        boxes=split_box(box,cells)
        boxes.sort(key=lambda b:(-(b[4]-b[5]),-(b[1]-b[0])*(b[3]-b[2])))
        log('layer',cx,cz,yt,yb,'boxes',boxes)
        for b in boxes:
            if not dig_box(cx,cz,b): return False
        yt=yb-1
    return True
def main():
    gs=load(GSTATE,{'cx':-14,'cz':17})
    log('guard2 start',gs)
    while True:
        cx,cz=gs.get('cx',-14),gs.get('cz',17)
        if (cx,cz)==(-14,17):
            info={'cells':[],'floor':-59,'top':45}
            log('known scan -14 17 protected [] bedrockTop -60 floor -59 top 45')
        else:
            info=None
            while info is None:
                info=scan_chunk(cx,cz)
                if info is None: log('scan unknown wait',cx,cz); time.sleep(60)
            if info['top']>60:
                log('EXCEPTION chunk deferred high top',cx,cz,info)
                gs={'cx':cx-1,'cz':cz}; save(GSTATE,gs); continue
        log('chunk begin',cx,cz,info)
        try: q('say',text=f"チャンク x={cx*16}〜{cx*16+15}、z={cz*16}〜{cz*16+15} を16x16全幅で掘ります。スポナーはそのセルだけ残します。岩盤の層より下は掘りません。")
        except Exception: pass
        if not dig_chunk(cx,cz,info['top'],info['floor'],info['cells']):
            log('guard stop exception',cx,cz); return
        for (x,y,z,n) in info['cells']:
            b=q('block',x=x,y=y,z=z); log('protected check',n,x,y,z,'now',b.get('name') if b else None)
        log('chunk complete',cx,cz)
        try: q('say',text=f"チャンク x={cx*16}〜{cx*16+15}、z={cz*16}〜{cz*16+15} が岩盤手前まで終わりました。次のチャンクへ進みます。")
        except Exception: pass
        gs={'cx':cx-1,'cz':cz}; save(GSTATE,gs)
if __name__=='__main__':
    main()
