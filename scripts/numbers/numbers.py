#!/usr/bin/env python3
"""The four numbers of Practice.md "Landing is inference", for a window (default: the last 7 days). READ-ONLY.

  python3 -I numbers.py [--days 7] [--json out.json]

  blue share     model inference time / ask -> ready, over the ships that LANDED in the window (ship-results/<name>.landed,
                 server/landing.ts: every part the change touched runs it). Per ship: the transcript that ran
                 `bin/submit <wt> <name>` and the chat session it belongs to; ask = Carl's last message in that session
                 before the submitting transcript began; ready = the .landed time; inference = the union of each API
                 response's time (api-request line -> its last assistant chunk, report 36 agent-split.py's rule) in
                 those transcripts inside [ask, ready]. Reported as a total share (sum / sum) and the median ask's.
  tokens per ask median total tokens (in + out + cache read + cache write) per ask of Carl's: scoreboard.py (report 24).
  limit hours    hours a turn was held by the usage limit: scoreboard.py's time_split_hours.limit.
  failed ships   ship results in the window that did not exit 0, and their share: scoreboard.py's ships.
Ships accepted before landing was first followed (12-09) have no .landed and are not in the blue share.
"""
import argparse, bisect, glob, json, os, re, statistics, subprocess, sys, time
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = "/home/carlwilsn"
SHIPS = f"{HOME}/agent-work/vault-chat/ship-results"
PROJECTS = f"{HOME}/.local/state/vault-chat-server/claude/config/projects"

def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()

def kv(path):
    out = {}
    for line in open(path, errors="replace"):
        if "=" in line and not line.startswith(" "):
            k, v = line.rstrip("\n").split("=", 1)
            out.setdefault(k, v)
    return out

def events(f):
    """(t, kind) per line: req (api-request), asst (msg id), carl (a message of Carl's)."""
    ev = []
    for l in open(f, errors="replace"):
        if '"type":"api-request"' not in l and '"type":"assistant"' not in l and '"type":"user"' not in l: continue
        try: j = json.loads(l)
        except Exception: continue
        t = j.get("timestamp")
        if not t: continue
        t = ts(t); ty = j.get("type")
        if ty == "api-request": ev.append((t, "req", None))
        elif ty == "assistant": ev.append((t, "asst", (j.get("message") or {}).get("id")))
        elif ty == "user":
            c = (j.get("message") or {}).get("content")
            text = c if isinstance(c, str) else " ".join(x.get("text", "") for x in (c or []) if isinstance(x, dict) and x.get("type") == "text")
            if text.startswith("[Carl,"): ev.append((t, "carl", None))
    return ev

def inference(ev):
    """[(start, end)] per API response: its request to its last chunk."""
    out = {}; req = None
    for t, k, d in ev:
        if k == "req": req = t
        elif k == "asst" and d:
            s, _ = out.get(d, (req if req is not None else t, t))
            out[d] = (s, t)
    return list(out.values())

def union(ivs, lo, hi):
    tot = 0.0; cur = None
    for a, b in sorted((max(a, lo), min(b, hi)) for a, b in ivs if b > lo and a < hi):
        if cur and a <= cur[1]: cur[1] = max(cur[1], b)
        else:
            if cur: tot += cur[1] - cur[0]
            cur = [a, b]
    if cur: tot += cur[1] - cur[0]
    return tot

def submitter(name, since):
    """The transcript that ran `bin/submit <wt> <name>`, newest first among those written since `since`."""
    pat = re.compile(r"bin/submit\s+\S+\s+" + re.escape(name) + r"[\s\"']")
    best = None
    for f in glob.glob(f"{PROJECTS}/*/*.jsonl") + glob.glob(f"{PROJECTS}/*/*/subagents/*.jsonl"):
        try:
            if os.path.getmtime(f) < since: continue
            with open(f, errors="replace") as h:
                if not any("bin/submit" in l and pat.search(l) for l in h): continue
        except OSError:
            continue
        if not best or os.path.getmtime(f) > os.path.getmtime(best): best = f
    return best

def readies(lo, hi, to):
    """(ship name, ready time): to="landed": the .landed files; to="accepted": accepted .result files (their mtime)."""
    for p in glob.glob(f"{SHIPS}/*.{'landed' if to == 'landed' else 'result'}"):
        if to == "landed":
            try: ready = ts(kv(p)["landed"])
            except Exception: continue
        else:
            if os.path.basename(p).startswith("nightly-") or "Accepted " not in open(p, errors="replace").read(): continue
            ready = os.path.getmtime(p)
        if lo <= ready < hi: yield os.path.basename(p).rsplit(".", 1)[0], ready

def blue(lo, hi, to="landed"):
    rows = []
    for name, ready in readies(lo, hi, to):
        sub = submitter(name, lo - 3 * 86400)
        if not sub: rows.append({"ship": name, "skip": "no submitting transcript"}); continue
        root = sub.split("/subagents/")[0] + ".jsonl" if "/subagents/" in sub else sub
        sev = events(sub); rev = events(root) if root != sub else sev
        began = sev[0][0] if sev else ready
        carl = [t for t, k, _ in rev if k == "carl" and t <= began + 1]
        if not carl: rows.append({"ship": name, "skip": "no message of Carl's before it"}); continue
        ask = carl[-1]
        span = ready - ask
        inf = union(inference(sev) + (inference(rev) if root != sub else []), ask, ready)
        rows.append({"ship": name, "ask": ask, "ready": ready, "span_min": round(span / 60, 1), "inference_min": round(inf / 60, 1), "blue_pct": round(100 * inf / span, 1) if span > 0 else None})
    ok = [r for r in rows if r.get("blue_pct") is not None]
    return {
        "ships": len(ok),
        "skipped": [r for r in rows if "skip" in r],
        "total_pct": round(100 * sum(r["inference_min"] for r in ok) / sum(r["span_min"] for r in ok), 1) if ok and sum(r["span_min"] for r in ok) > 0 else None,
        "median_pct": round(statistics.median(r["blue_pct"] for r in ok), 1) if ok else None,
        "median_ready_min": round(statistics.median(r["span_min"] for r in ok), 1) if ok else None,
        "per_ship": ok,
    }

def scoreboard(lo, hi):
    since = datetime.fromtimestamp(lo + 86400).strftime("%Y-%m-%d"); until = datetime.fromtimestamp(hi + 86400).strftime("%Y-%m-%d")
    out = f"/tmp/vc-numbers-scoreboard-{os.getpid()}.json"
    r = subprocess.run([sys.executable, "-I", f"{HERE}/scoreboard.py", "--since", since, "--until", until, "--json", out], capture_output=True, text=True, timeout=1800)
    if r.returncode != 0: return {"error": (r.stderr or r.stdout)[-400:]}
    s = json.load(open(out))["summary"]; os.remove(out)
    sh = s["ships"]
    return {"asks": s["asks"], "tokens_per_ask_median": s["tokens_per_ask_total"]["median"], "limit_hours": s["time_split_hours"]["limit"], "window": s["window"],
            "failed_ships": {"runs": sh["runs"], "failed": sh["failed"], "share_pct": round(100 * sh["failed"] / sh["runs"], 1) if sh["runs"] else None}}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=float, default=7)
    ap.add_argument("--json")
    a = ap.parse_args()
    hi = time.time(); lo = hi - a.days * 86400
    sb = scoreboard(lo, hi)
    out = {
        "at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "days": a.days,
        "blue": blue(lo, hi),
        # The same, to acceptance (report 36's ask -> commit / accepted), for every accepted ship: comparable before landing was followed.
        "blue_to_accepted": {k: v for k, v in blue(lo, hi, "accepted").items() if k != "per_ship"},
        "tokens_per_ask_median": sb.get("tokens_per_ask_median"),
        "limit_hours": sb.get("limit_hours"),
        "asks": sb.get("asks"),
        "failed_ships": sb.get("failed_ships"),
        "window": sb.get("window"),
        **({"scoreboard_error": sb["error"]} if "error" in sb else {}),
    }
    b, ba, f = out["blue"], out["blue_to_accepted"], out["failed_ships"] or {}
    out["line"] = (f"blue {b['total_pct']}% of ask->landed over {b['ships']} ships (median {b['median_pct']}%, ready {b['median_ready_min']} min); "
                   f"to accepted {ba['total_pct']}% over {ba['ships']} (median {ba['median_pct']}%); "
                   f"tokens/ask {out['tokens_per_ask_median']}; limit {out['limit_hours']} h; failed ships {f.get('failed')}/{f.get('runs')}")
    if a.json:
        with open(a.json, "w") as h: json.dump(out, h, indent=1)
    print(out["line"])

if __name__ == "__main__":
    main()
