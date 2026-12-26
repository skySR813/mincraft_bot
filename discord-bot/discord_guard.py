#!/usr/bin/env python3
"""Discord-initiated digging guard.

Reads a job JSON written by the Discord bot (chunk, start layer,
bedrock floor, protected cells from the pre-dig scan) and reuses the
proven external guard logic in linux-agent/openpit_guard2.py:
layer-by-layer 16x16 digging, protected cells split out as single
cells, floor enforced above bedrock, stall escape with a few blocks
only, stop on missing pickaxe. Runs detached from the Discord bot so
digging enforcement survives a Discord bot restart.
"""
import json
import os
import sys
import time

AGENT_DIR = os.path.expanduser(os.environ.get(
    'MC_AGENT_DIR', '~/mc-ros-prototype/linux-agent'))


def main():
    job_path = sys.argv[1]
    with open(job_path) as f:
        job = json.load(f)
    os.chdir(AGENT_DIR)
    sys.path.insert(0, AGENT_DIR)
    import openpit_guard2 as g
    g.LOG = os.path.join(os.path.dirname(os.path.abspath(job_path)),
                         'dig-guard.log')
    cx, cz = job['cx'], job['cz']
    top, floor = job['top'], job['floor']
    cells = [tuple(c) for c in job.get('cells') or []]
    g.log('discord guard start', cx, cz, 'top', top, 'floor', floor,
          'protected', cells)
    # Scaffold prohibition stays on; the guard's stall escape lifts it
    # only for a few blocks and restores it afterwards.
    open('no_scaffold.flag', 'w').close()
    ok = False
    try:
        ok = g.dig_chunk(cx, cz, top, floor, cells)
    except Exception as e:  # noqa: BLE001 - report and stop
        g.log('discord guard exception', cx, cz, repr(e))
    g.log('discord guard end', cx, cz, 'ok', ok)
    try:
        job['finishedAt'] = time.strftime('%Y-%m-%dT%H:%M:%S')
        job['ok'] = bool(ok)
        with open(job_path, 'w') as f:
            json.dump(job, f, indent=1)
    except Exception:
        pass
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
