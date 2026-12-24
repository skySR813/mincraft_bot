import json,time,os,contextlib,io,collections
os.chdir(os.path.dirname(os.path.abspath(__file__)))
from agent_cmd import req
LOG='openpit_guard.log'; GSTATE='openpit_guard_state.json'; STATE='chunk_dig_state.json'
PROT={'spawner','trial_spawner','vault','chest','trapped_chest','ender_chest','barrel'}
def log(*a):
    m=time.strftime('%Y-%m-%d %H:%M:%S ')+' '.join(str(x) for x in a)
    open(LOG,'a').write(m+'\n')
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
def start(cx,bounds,yt,yb,reset):
    q('setMemory',memory={'chunkDigAuto':False})
    p={'chunkX':cx,'chunkZ':16,'bounds':bounds,'yTop':yt,'yBottom':yb,'maxBlocks':100000,'chest':None,'reset':reset,'force':True,'timeoutMs':900000,'autoNext':True}
    r=q('runSkill',skill='chunk_dig',params=p); log('start',cx,bounds,yt,yb,'reset',reset,str(r)[:160]); return r
def scan_chunk(cx):
    cells=[]; bedrock=-64; tops=[]; nulls=0; total=0
    for x in range(cx*16,cx*16+16):
        for z in range(256,272):
            top=None
            for y in range(80,-65,-1):
                total+=1
                b=q('block',x=x,y=y,z=z); n=b.get('name') if b else None
                if n is None: nulls+=1; continue
                if top is None and n not in ('air','cave_air','void_air'): top=y
                if n in PROT: cells.append((x,y,z,n))
                if n=='bedrock' and y>bedrock: bedrock=y
            if top is not None: tops.append(top)
    log('scan chunk',cx,'protectedCells',cells,'bedrockTop',bedrock,'topMax',max(tops) if tops else None,'nullRatio',round(nulls/max(total,1),3))
    if not tops or nulls/total>0.5: return None
    return {'cells':cells,'floor':bedrock+1,'top':max(tops)}
def split_box(box,pts):
    # box=(x0,x1,z0,z1,yt,yb); pts inside box -> boxes covering all but pts
    inside=[p for p in pts if box[0]<=p[0]<=box[1] and box[2]<=p[2]<=box[3] and box[5]<=p[1]<=box[4]]
    if not inside: return [box]
    px,py,pz=inside[0][:3]; x0,x1,z0,z1,yt,yb=box; out=[]
    subs=[(x0,px-1,z0,z1,yt,yb),(px+1,x1,z0,z1,yt,yb),
          (px,px,z0,pz-1,yt,yb),(px,px,pz+1,z1,yt,yb),
          (px,px,pz,pz,yt,py+1),(px,px,pz,pz,py-1,yb)]
    for s in subs:
        if s[0]<=s[1] and s[2]<=s[3] and s[4]>=s[5]:
            out+=split_box(s,inside[1:])
    return out
def dig_box(cx,box):
    x0,x1,z0,z1,yt,yb=box
    bounds={'xMin':x0,'xMax':x1,'zMin':z0,'zMax':z1}
    total=(x1-x0+1)*(z1-z0+1)*(yt-yb+1)
    st=load(STATE,{})
    same=st.get('bounds')==bounds and st.get('yTop')==yt and st.get('yBottom')==yb
    if same and (st.get('complete') or st.get('nextIndex',0)>=total):
        log('box already complete',cx,box); return True
    if not (same and running()):
        start(cx,bounds,yt,yb,not same)
    last=None; last_at=time.time(); restarts=0; last_check=0
    while True:
        time.sleep(5)
        st=load(STATE,{})
        prog=(st.get('bounds'),st.get('yTop'),st.get('yBottom'),st.get('nextIndex'),st.get('dug'))
        if prog!=last: last=prog; last_at=time.time()
        if st.get('bounds')==bounds and st.get('yTop')==yt and st.get('yBottom')==yb and (st.get('complete') or st.get('nextIndex',0)>=total):
            log('box complete',cx,box,st.get('nextIndex'),'/',total,'dug',st.get('dug'),'skip',st.get('skipped')); return True
        if time.time()-last_check>60:
            last_check=time.time()
            try:
                o=q('observe'); inv=collections.Counter(i['name'] for i in o.get('inventory',[]))
                if not any('pickaxe' in k for k in inv):
                    log('EXCEPTION no pickaxe',o.get('position')); q('say',text='ツルハシがないため露天掘りを止めています。'); return False
                if o.get('food',20)<=6: log('eatBest',o.get('food')); q('eatBest')
            except Exception as e: log('observe err',e)
        stall=time.time()-last_at
        if stall>180 and not running():
            log('resume stalled',cx,box); start(cx,bounds,yt,yb,False); last_at=time.time(); restarts+=1
        elif stall>900:
            sk=running(); log('EXCEPTION long stall restart',cx,box,prog)
            if sk: q('cancelSkill',skillId=sk.get('id')); time.sleep(5)
            restarts+=1
            if restarts>3: log('EXCEPTION box abandoned',cx,box); return True
            start(cx,bounds,yt,yb,False); last_at=time.time()
def dig_chunk(cx,top,floor,cells):
    yt=top
    while yt>=floor:
        yb=max(floor,yt-3)
        box=(cx*16,cx*16+15,256,271,yt,yb)
        boxes=split_box(box,cells)
        boxes.sort(key=lambda b:(-(b[4]-b[5]),-(b[1]-b[0])*(b[3]-b[2])))
        log('layer',cx,yt,yb,'boxes',boxes)
        for b in boxes:
            if not dig_box(cx,b): return False
        yt=yb-1
    return True
def main():
    gs=load(GSTATE,{'chunk':-14})
    if gs.get('stage')==0: gs={'chunk':-14}
    log('guard v2 fullwidth start',gs)
    while True:
        cx=gs.get('chunk',-14)
        if cx==-14:
            info={'cells':[(-216,-6,263,'trial_spawner'),(-211,-5,260,'vault'),(-211,-6,271,'chest')],'floor':-59,'top':45}
        else:
            info=None
            while info is None:
                info=scan_chunk(cx)
                if info is None: log('scan unknown wait',cx); time.sleep(60)
        log('chunk begin',cx,info)
        try: q('say',text=f"チャンク x={cx*16}〜{cx*16+15}、z=256〜271 を16x16全幅で掘ります。スポナーはそのセルだけ残します。岩盤の層より下は掘りません。")
        except Exception: pass
        if not dig_chunk(cx,info['top'],info['floor'],info['cells']): return
        # verify protected cells intact
        for (x,y,z,n) in info['cells']:
            b=q('block',x=x,y=y,z=z); log('protected check',n,x,y,z,'now',b.get('name') if b else None)
        log('chunk complete',cx)
        try: q('say',text=f"チャンク x={cx*16}〜{cx*16+15} が岩盤手前まで終わりました。次のチャンクへ進みます。")
        except Exception: pass
        gs={'chunk':cx-1}; save(GSTATE,gs)
if __name__=='__main__':
    main()
