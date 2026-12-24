import os,sys,time,contextlib,io,collections,statistics
os.chdir(os.path.expanduser('~/mc-ros-prototype/linux-agent')); sys.path.insert(0,os.getcwd())
from agent_cmd import req
def q(c,**k):
    with contextlib.redirect_stdout(io.StringIO()): return req(c,**k)
PROT={'spawner','trial_spawner','vault','chest','trapped_chest','ender_chest','barrel'}
BUILD_SUB=('planks','door','bed','crafting_table','furnace','fence','torch','lantern','glass','brick','stairs','slab','wool','carpet','sign','anvil','enchanting','bookshelf','shulker','hopper','dispenser','dropper','piston','observer','redstone','rail','ladder','scaffolding','concrete','terracotta','glazed','waxed','cut_copper','copper_block','copper_bulb','copper_grate','copper_door','copper_trapdoor','tuff_bricks','polished','chiseled','smooth_stone','stone_bricks','iron_bars','chain','beacon','lectern','loom','smithing','stonecutter','grindstone','composter','cauldron','bell','campfire','flower_pot','banner','candle')
def is_build(n): return n and any(s in n for s in BUILD_SUB)
def is_veg(n): return n and ('leaves' in n or n.endswith('_log') or n.endswith('_wood') or 'grass' in n or 'flower' in n or 'sapling' in n or 'vine' in n or 'mushroom' in n or n in ('fern','large_fern','dead_bush','sugar_cane','bamboo','kelp','seagrass','tall_seagrass','lily_pad','snow','powder_snow'))
for cx,cz in [(-13,17),(-14,18),(-12,17),(-13,18)]:
    t0=time.time(); tops=[]; gtops=[]; prot=[]; build=[]; bedrock=-64; nulls=0; total=0; water_top=0
    for x in range(cx*16,cx*16+16):
        for z in range(cz*16,cz*16+16):
            top=None; gtop=None
            for y in range(80,-65,-1):
                total+=1
                b=q('block',x=x,y=y,z=z); n=b.get('name') if b else None
                if n is None: nulls+=1; continue
                if top is None and n not in ('air','cave_air','void_air'):
                    top=y
                    if n=='water': water_top+=1
                if gtop is None and n not in ('air','cave_air','void_air','water') and not is_veg(n): gtop=y
                if n in PROT: prot.append((x,y,z,n))
                if is_build(n): build.append((x,y,z,n))
                if n=='bedrock' and y>bedrock: bedrock=y
            if top is not None: tops.append(top)
            if gtop is not None: gtops.append(gtop)
    print(f"chunk {cx},{cz} x={cx*16}..{cx*16+15} z={cz*16}..{cz*16+15} scanSec={time.time()-t0:.0f} nullRatio={nulls/total:.3f}",flush=True)
    if gtops:
        print(f"  groundTop max={max(gtops)} median={statistics.median(gtops)} min={min(gtops)} cols>=60:{sum(1 for t in gtops if t>=60)} cols<45:{sum(1 for t in gtops if t<45)} waterTopCols={water_top}",flush=True)
    print(f"  protected={prot}",flush=True)
    bc=collections.Counter(n for _,_,_,n in build)
    print(f"  buildingBlocks={len(build)} {dict(bc)} examples={build[:10]}",flush=True)
    print(f"  bedrockTop={bedrock} floor={bedrock+1}",flush=True)
