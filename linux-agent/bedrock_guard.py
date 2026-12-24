import json, time, os, sys
os.chdir(os.path.dirname(os.path.abspath(__file__)))
from agent_cmd import req

FLOOR = -59  # highest bedrock in current bounds is y=-60; never dig y<=-60
STATE = 'chunk_dig_state.json'
LOG = 'bedrock_guard.log'

def log(*a):
    msg = time.strftime('%Y-%m-%d %H:%M:%S ') + ' '.join(str(x) for x in a)
    print(msg, flush=True)
    with open(LOG, 'a') as f:
        f.write(msg + '\n')

def load_state():
    try:
        with open(STATE) as f:
            return json.load(f)
    except Exception:
        return None

def running_skill():
    try:
        r = req('skillStatus')
        skills = (r or {}).get('skills') or []
        for s in reversed(skills):
            if s.get('name') == 'chunk_dig' and s.get('status') == 'running':
                return s
    except Exception as e:
        log('skillStatus error', e)
    return None

def start_range(st, y_top, y_bottom, reset):
    params = {
        'chunkX': st.get('chunkX', -14), 'chunkZ': st.get('chunkZ', 16),
        'bounds': st.get('bounds'), 'yTop': y_top, 'yBottom': y_bottom,
        'maxBlocks': 10000, 'chest': None, 'reset': reset,
        'force': True, 'timeoutMs': 900000, 'autoNext': True,
    }
    r = req('runSkill', skill='chunk_dig', params=params)
    log('start range', y_top, y_bottom, 'reset', reset, 'result', str(r)[:300])
    return r

log('guard start floor', FLOOR)
# Disable built-in auto-next (which would go to y=-64); guard starts capped ranges instead.
try:
    r=req('setMemory', memory={'chunkDigAuto': False}); log('disable auto ok', (r or {}).get('ok'))
except Exception as e:
    log('setMemory error', e)

last_start = time.time()
last_progress = None
last_progress_at = time.time()
while True:
    st = load_state()
    if not st:
        time.sleep(5); continue
    y_top, y_bottom = st.get('yTop'), st.get('yBottom')
    total = 0
    b = st.get('bounds') or {}
    if b and y_top is not None and y_bottom is not None:
        total = (b['xMax']-b['xMin']+1) * (b['zMax']-b['zMin']+1) * (y_top-y_bottom+1)
    complete = bool(st.get('complete')) or (total and st.get('nextIndex', 0) >= total and not st.get('recheck'))
    # Safety: if a range below the floor somehow started, cancel and restart capped.
    if y_bottom is not None and y_bottom < FLOOR:
        sk = running_skill()
        log('range below floor detected', y_top, y_bottom, 'skill', sk and sk.get('id'))
        if sk:
            log('cancel', req('cancelSkill', skillId=sk.get('id')))
            time.sleep(3)
        if y_top is not None and y_top >= FLOOR:
            start_range(st, y_top, FLOOR, True)
        else:
            log('already below floor top; stopping')
            break
        time.sleep(5); continue
    if complete:
        if y_bottom <= FLOOR:
            try:
                req('setMemory', memory={'chunkDigAuto': False})
                req('say', text='岩盤が見える層に到達したため、掘削をここで止めます。岩盤の層より下は掘りません。')
            except Exception as e:
                log('final notify error', e)
            log('complete at floor', y_top, y_bottom, st.get('nextIndex'), '/', total)
            break
        # Start next capped range if nothing is running.
        if time.time() - last_start >= 10:
            sk = running_skill()
            if not sk:
                nt = y_bottom - 1
                nb = max(FLOOR, nt - 3)
                start_range(st, nt, nb, True)
                last_start = time.time()
    else:
        # Incomplete: only check/resume if progress has stalled for 60s.
        prog = (y_top, y_bottom, st.get('nextIndex'))
        if prog != last_progress:
            last_progress = prog; last_progress_at = time.time()
        if time.time() - last_progress_at >= 60 and time.time() - last_start >= 60:
            sk = running_skill()
            if not sk:
                log('resume incomplete range', y_top, y_bottom, st.get('nextIndex'), '/', total)
                start_range(st, y_top, max(FLOOR, y_bottom), False)
                last_start = time.time()
    time.sleep(5)
log('guard exit')
