"""The box's rotated JSONL logs (server/boxLogs.ts: x.jsonl, then x.jsonl.1, .2 …), read as one. READ-ONLY."""
import glob, re

def files(path):
    """The live file, then the rotated ones, newest first."""
    old = [(int(m[1]), p) for p in glob.glob(glob.escape(path) + ".*") for m in [re.fullmatch(r"\.(\d+)", p[len(path):])] if m]
    return [path] + [p for _, p in sorted(old)]

def lines(path):
    """Every line once, oldest first. Read from the live file back: one that rotates meanwhile is met twice, never missed."""
    seen, parts = set(), []
    for p in files(path):
        try: text = open(p, errors="replace").read()
        except FileNotFoundError: continue
        fresh = [l for l in dict.fromkeys(text.splitlines()) if l.strip() and l not in seen]
        seen.update(fresh); parts.append(fresh)
    return [l for part in reversed(parts) for l in part]
