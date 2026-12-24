import os,sys,time,collections
os.chdir(os.path.expanduser('~/mc-ros-prototype/linux-agent')); sys.path.insert(0,os.getcwd())
import openpit_guard2 as g
g.LOG='openpit_guard3.log'
BUILD_SUB=('planks','door','bed','crafting_table','furnace','fence','torch','lantern','glass','brick','stairs','slab','wool','carpet','sign','anvil','enchanting','bookshelf','shulker','hopper','dispenser','dropper','piston','observer','rail','ladder','scaffolding','concrete','terracotta','glazed','waxed','cut_copper','copper_block','copper_bulb','copper_grate','copper_door','copper_trapdoor','tuff_bricks','polished','chiseled','smooth_stone','stone_bricks','iron_bars','chain','beacon','lectern','loom','smithing','stonecutter','grindstone','composter','cauldron','bell','campfire','flower_pot','banner','candle')
def is_build(n):
    if not n or n=='bedrock' or n.endswith('redstone_ore'): return False
    return any(s in n for s in BUILD_SUB)
def is_veg(n):
    return n and ('leaves' in n or n.endswith('_log') or n.endswith('_wood') or 'grass' in n or 'flower' in n or 'sapling' in n or 'vine' in n or 'mushroom' in n or n in ('fern','large_fern','dead_bush','sugar_cane','bamboo','kelp','seagrass','tall_seagrass','lily_pad','snow'))
def scan_extra(cx,cz):
    build=0; examples=[]; gtops=[]
    for x in range(cx*16,cx*16+16):
        for z in range(cz*16,cz*16+16):
            gtop=None
            for y in range(80,-65,-1):
                b=g.q('block',x=x,y=y,z=z); n=b.get('name') if b else None
                if gtop is None and n and n not in ('air','cave_air','void_air','water') and not is_veg(n): gtop=y
                if is_build(n):
                    build+=1
                    if len(examples)<8: examples.append((x,y,z,n))
            if gtop is not None: gtops.append(gtop)
    return build,examples,(max(gtops) if gtops else None)
CANDIDATES=[(-14,18),(-15,18),(-14,19),(-15,19),(-15,17),(-16,18),(-16,19),(-14,20),(-15,20),(-16,20),(-13,19),(-13,20),(-17,18),(-17,19),(-17,20)]
g.log('nearby guard start candidates',CANDIDATES)
try: g.q('say',text='前回の露天掘りの周辺に戻りました。すでに掘って下がっている穴の隣から16x16全幅で掘ります。家や建築物・整地された土地は壊しません。スポナーはそのセルだけ残し、岩盤の層より下は掘りません。')
except Exception: pass
for cx,cz in CANDIDATES:
    info=None; tries=0
    while info is None and tries<10:
        info=g.scan_chunk(cx,cz); tries+=1
        if info is None: g.log('scan unknown wait',cx,cz); time.sleep(60)
    if info is None:
        g.log('chunk skipped unscannable',cx,cz); continue
    build,examples,gtop=scan_extra(cx,cz)
    g.log('candidate check',cx,cz,'groundTop',gtop,'buildingBlocks',build,'examples',examples,'protected',info['cells'],'floor',info['floor'])
    if build>200:
        g.log('chunk skipped building/structure present',cx,cz,build); continue
    if gtop is None or gtop>60:
        g.log('chunk deferred high top',cx,cz,gtop); continue
    if gtop<=info['floor']:
        g.log('chunk already dug to floor',cx,cz,gtop); continue
    try: g.q('say',text=f"チャンク x={cx*16}〜{cx*16+15}、z={cz*16}〜{cz*16+15} を16x16全幅で掘ります。")
    except Exception: pass
    ok=g.dig_chunk(cx,cz,gtop,info['floor'],info['cells'])
    g.log('chunk done',cx,cz,'ok',ok)
    if not ok:
        g.log('nearby guard stop exception',cx,cz); break
    for (x,y,z,n) in info['cells']:
        b=g.q('block',x=x,y=y,z=z); g.log('protected check',n,x,y,z,'now',b.get('name') if b else None)
g.log('nearby guard end')
