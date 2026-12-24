#!/usr/bin/env python3
"""prismarine-viewer 1.33.0: render sections below y=0 (1.18+ world height -64..320).

Upstream bugs fixed:
1. viewer/lib/worldrenderer.js addColumn/removeColumn only dirtied y=0..255,
   so negative sections were never meshed (and y=256..319 neither).
2. viewer/lib/worker.js checked chunk.sections[floor(y/16)], which is
   undefined for y<0 because sections are indexed from chunk.minY (-64).
3. viewer/lib/models.js skipped every face whose neighbour had y<0.

4. lib/index.js only set the third-person camera target when pos.y > 0,
   so opening the viewer while the bot is underground left the camera
   at the origin showing only the light-blue background.
5. Cache-busting version query on index.js/worker.js so phone browsers
   do not keep running the old bundle/worker from cache.

Patches both the viewer sources and the prebuilt public bundles that are
actually served. Idempotent; safe to re-run after `npm install`
(node_modules is wiped on reinstall, this script lives outside it).
"""
import pathlib
import sys

BASE = pathlib.Path(__file__).resolve().parent.parent / "node_modules" / "prismarine-viewer"

REPLACEMENTS = {
    "viewer/lib/worldrenderer.js": [
        ("for (let y = 0; y < 256; y += 16)", "for (let y = -64; y < 320; y += 16)", 2),
        ("src = 'worker.js'", "src = 'worker.js?v=20261224c'", 1),
    ],
    "lib/index.js": [
        ("if (pos.y > 0 && firstPositionUpdate)", "if (firstPositionUpdate)", 1),
    ],
    "public/index.html": [
        ('src="index.js"', 'src="index.js?v=20261224c"', 1),
    ],
    "viewer/lib/worker.js": [
        ("chunk.sections[Math.floor(y / 16)]",
         "chunk.sections[Math.floor((y - (chunk.minY || 0)) / 16)]", 2),
    ],
    "viewer/lib/models.js": [
        ("if (neighbor.position.y < 0) continue",
         "if (neighbor.position.y < -64) continue", 2),
    ],
    "public/index.js": [
        ("for(let i=0;i<256;i+=16)", "for(let i=-64;i<320;i+=16)", 2),
        ('t="worker.js"', 't="worker.js?v=20261224c"', 1),
        ("if(t.y>0&&s&&(", "if(s&&(", 1),
    ],
    "public/worker.js": [
        ("i.sections[Math.floor(a/16)]",
         "i.sections[Math.floor((a-(i.minY||0))/16)]", 1),
        ("l.sections[Math.floor(n/16)]",
         "l.sections[Math.floor((n-(l.minY||0))/16)]", 1),
        ("if(g.position.y<0)continue;", "if(g.position.y<-64)continue;", 1),
        ("if(n.position.y<0)continue}", "if(n.position.y<-64)continue}", 1),
    ],
}


def main():
    if not BASE.is_dir():
        print(f"prismarine-viewer not found at {BASE}; nothing to patch")
        return 0
    failed = False
    for rel, reps in REPLACEMENTS.items():
        path = BASE / rel
        if not path.is_file():
            print(f"MISSING {rel}")
            failed = True
            continue
        text = path.read_text(encoding="utf-8")
        for old, new, expected in reps:
            n_old, n_new = text.count(old), text.count(new)
            if n_old == expected and n_new == 0:
                text = text.replace(old, new)
                print(f"patched {rel}: {old!r} x{expected}")
            elif n_old == 0 and n_new == expected:
                print(f"already patched {rel}: {new!r} x{expected}")
            else:
                print(f"UNEXPECTED {rel}: old={n_old} new={n_new} expected={expected} for {old!r}")
                failed = True
        path.write_text(text, encoding="utf-8")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
