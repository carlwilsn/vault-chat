#!/usr/bin/env python3
"""The four numbers of Practice.md "Landing is inference", for a window (default: the last 7 days). READ-ONLY.

  python3 -I numbers.py [--days 7] [--json out.json] [--previous last.json]

  coverage       the ships of the window that were tied to an ask / all of them; the rest are named with why not. Every
                 other number here is over the tied ones only, so read it first. With --previous (the last night's
                 file): `stale` says since when the sample is the same ships.
  blue share     model inference time / ask -> ready, over the ships that LANDED in the window (ship-results/<name>.landed,
                 server/landing.ts: every part the change touched runs it). ask = Carl's message the ship answers
                 (ships.py: how it is found); ready = the .landed time; inference = the union of each API response's
                 time (api-request line -> its last assistant chunk, report 36 agent-split.py's rule) inside
                 [ask, ready], in the transcript that submitted the ship and its chat, whatever else that chat did.
                 Reported as a total share (sum / sum) and the median ask's. A share alone can be gamed by a slow
                 model: read the minutes beside it.
  actual         the clock over all those ships, overlaps counted once; old_definitions: the figures as counted before
                 "held" and the forked workers' requests, side by side.
  split          the same [ask, ready] in parts that never overlap and always add up (ships.py). Its inference is
                 narrower than the blue share's: only this ship's work, and not while the gate already runs.
  tokens per ask median total tokens (in + out + cache read + cache write) per ask of Carl's: scoreboard.py (report 24).
                 With its count and `log_span`, the time the turns log really covers (short: less than the window).
  limit hours    hours a turn was held by the usage limit: scoreboard.py's time_split_hours.limit.
  failed ships   ship results in the window that did not exit 0, and their share: scoreboard.py's ships.
Ships accepted before landing was first followed (12-09) have no .landed and are not in the blue share.
"""
import argparse, glob, json, os, statistics, subprocess, sys, time
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.append(HERE)  # python3 -I leaves it out; last, or numbers.py would stand in for the standard module
sys.dont_write_bytecode = True  # nothing written in the checkout it runs from
import logs
import ships as S

HOME = "/home/carlwilsn"
SHIPS = f"{HOME}/agent-work/vault-chat/ship-results"
STATE = f"{HOME}/.local/state/vault-chat-server"
PROJECTS = f"{STATE}/claude/config/projects"
REPO = f"{HOME}/vc/projects/vault-chat"

def kv(path):
    out = {}
    for line in open(path, errors="replace"):
        if "=" in line and not line.startswith(" "):
            k, v = line.rstrip("\n").split("=", 1)
            out.setdefault(k, v)
    return out

def readies(ships, lo, hi, to):
    """{name: {ready, accepted, branch, sha, parts}}: to="landed": the .landed files; to="accepted": accepted .result files (their mtime)."""
    out = {}
    for p in glob.glob(f"{ships}/*.{'landed' if to == 'landed' else 'result'}"):
        name = os.path.basename(p).rsplit(".", 1)[0]
        if name.startswith("nightly-") or os.path.getmtime(p) < lo: continue
        res = f"{ships}/{name}.result"
        r = kv(res) if os.path.exists(res) else {}
        accepted = os.path.getmtime(res) if r.get("exit") == "0" else None
        body = open(p, errors="replace").read()
        if to == "landed":
            try: ready = S.ts(kv(p)["landed"])
            except Exception: continue
        else:
            if "Accepted " not in body or accepted is None: continue
            ready = accepted
        if lo <= ready < hi: out[name] = {"ready": ready, "accepted": min(accepted or ready, ready), "branch": r.get("branch"), "sha": kv(p).get("sha"), "parts": body if to == "landed" else ""}
    return out

def blue(found, book, accepted, gates=(), landings=None):
    """The blue share, the coverage and (with landings) the split over the ships found."""
    rows, skipped, actual, spans = [], [], {}, []
    for name, x in sorted(found.items(), key=lambda kv: kv[1]["ready"]):
        m = book.match(name, x["ready"], accepted)
        if "skip" in m: skipped.append({"ship": name, "skip": m["skip"]}); continue
        ask, ready = m["ask"]["sent"], x["ready"]
        if ready <= ask: skipped.append({"ship": name, "skip": "ready before its ask"}); continue
        inf = S.length(S.cut([[ask, ready]], S.responses(m["submitter"]) + S.responses(m["root"]))[0])
        row = {"ship": name, "ask": round(ask, 3), "ready": ready, "via": m["via"], "chat": m["root"].key[:8], "span_min": round((ready - ask) / 60, 1), "inference_min": round(inf / 60, 1), "blue_pct": round(100 * inf / (ready - ask), 1)}
        old = S.length(S.cut([[ask, ready]], S.responses(m["submitter"], False) + S.responses(m["root"], False))[0])
        row["inference_written_min"] = round(old / 60, 1)
        if landings:
            trace = []
            s = S.split(m, ready, x["accepted"], gates, landings.of(x["sha"], x["parts"], x["accepted"]) if x["sha"] else {}, book, trace)
            for k, ivs in trace: actual.setdefault(k, []).extend(ivs)
            spans.append([ask, ready])
            row.update({"parts_min": {k: round(v / 60, 2) for k, v in s["parts"].items()}, "submits": s["submits"], "gate_runs": s["runs"], "behind_gate_min": round(s["behind_gate"] / 60, 1), "idle_until_his_message_min": round(s["until_him"] / 60, 1)})
        rows.append(row)
    med = lambda v: round(statistics.median(v), 1) if v else None
    span = sum(r["span_min"] for r in rows)
    out = {
        "ships": len(rows),
        "coverage": {"matched": len(rows), "total": len(found), "pct": round(100 * len(rows) / len(found), 1) if found else None},
        "skipped": skipped,
        "total_pct": round(100 * sum(r["inference_min"] for r in rows) / span, 1) if span else None,
        "median_pct": med([r["blue_pct"] for r in rows]),
        "median_ready_min": med([r["span_min"] for r in rows]),
        "median_inference_min": med([r["inference_min"] for r in rows]),
        "median_overhead_min": med([r["span_min"] - r["inference_min"] for r in rows]),
    }
    if landings and rows:
        sums = {k: sum(r["parts_min"][k] for r in rows) for k in S.PARTS}
        total = sum(sums.values())
        # Ask -> all of it is his to take: the ready time without the parts that were Carl's.
        out["median_less_carl_min"] = med([r["span_min"] - r["parts_min"]["carl"] for r in rows])
        out["split"] = {k: {"median_min": med([r["parts_min"][k] for r in rows]), "total_min": round(sums[k], 1), "share_pct": round(100 * sums[k] / total, 1), "actual_min": round(S.length(actual.get(k, [])) / 60, 1)} for k in sorted(S.PARTS, key=lambda k: -sums[k])}
        # Ships that ran together each count the same hours above; here the clock counts once (a minute can still be in two
        # parts, for two ships).
        clock = S.length(spans)
        out["actual"] = {"span_min": round(clock / 60, 1), "inference_pct": round(100 * S.length(actual.get("inference", [])) / clock, 1)}
        # The same ships as they were counted before 12-25 15:30: "held" was in idle (or unattributed), and a forked
        # worker's responses began at their first chunk. A change between these and the figures above is a label, not a speedup.
        out["old_definitions"] = {"total_pct": round(100 * sum(r["inference_written_min"] for r in rows) / span, 1), "idle_and_held_pct": round(100 * (sums["idle"] + sums["held"]) / total, 1)}
    return {**out, "per_ship": rows}

def stale(now, previous):
    """{since, why} when the sample is the same ships as the last file's: tonight's numbers say nothing new."""
    key = lambda d: sorted((r["ship"], round(r["ready"])) for r in (d.get("blue") or {}).get("per_ship") or [])
    if not previous or not now["blue"]["coverage"]["total"] or key(now) != key(previous): return None
    since = (previous.get("stale") or {}).get("since") or str(previous.get("at"))[:10]
    n = len(now["blue"]["skipped"])
    return {"since": since, "why": f"the same {now['blue']['ships']} ships since {since}" + (f", and {n} landed ships are not tied to an ask" if n else ", no other ship landed")}

def worktrees(repo):
    """{branch: {folder name}} of the repo's worktrees now."""
    out, at = {}, None
    for l in subprocess.run(["git", "-C", repo, "worktree", "list", "--porcelain"], capture_output=True, text=True).stdout.splitlines():
        if l.startswith("worktree "): at = os.path.basename(l[9:])
        elif l.startswith("branch refs/heads/agent/") and at: out.setdefault(l[18:], set()).add(at)
    return out

def scoreboard(lo, hi, state=STATE, ships=SHIPS):
    since = datetime.fromtimestamp(lo + 86400).strftime("%Y-%m-%d"); until = datetime.fromtimestamp(hi + 86400).strftime("%Y-%m-%d")
    out = f"/tmp/vc-numbers-scoreboard-{os.getpid()}.json"
    r = subprocess.run([sys.executable, "-I", f"{HERE}/scoreboard.py", "--since", since, "--until", until, "--json", out, "--state", state, "--ships", ships], capture_output=True, text=True, timeout=1800)
    if r.returncode != 0: return {"error": (r.stderr or r.stdout)[-400:]}
    s = json.load(open(out))["summary"]; os.remove(out)
    sh = s["ships"]
    return {"asks": s["asks"], "tokens_per_ask_median": s["tokens_per_ask_total"]["median"], "limit_hours": s["time_split_hours"]["limit"], "window": s["window"], "log_span": s["log_span"],
            "failed_ships": {"runs": sh["runs"], "failed": sh["failed"], "share_pct": round(100 * sh["failed"] / sh["runs"], 1) if sh["runs"] else None}}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=float, default=7)
    ap.add_argument("--json")
    ap.add_argument("--previous", help="the last night's file: flags a sample that did not change")
    # Other places to read (tests).
    ap.add_argument("--now", type=float, default=time.time())
    ap.add_argument("--ships", default=SHIPS); ap.add_argument("--projects", default=PROJECTS); ap.add_argument("--repo", default=REPO)
    ap.add_argument("--journal"); ap.add_argument("--builds", default=f"{STATE}/logs/host-builds.jsonl"); ap.add_argument("--state", default=STATE); ap.add_argument("--no-scoreboard", action="store_true")
    a = ap.parse_args()
    hi = a.now; lo = hi - a.days * 86400
    sb = {} if a.no_scoreboard else scoreboard(lo, hi, a.state, a.ships)
    book = S.Book(S.load(a.projects, lo - 3 * 86400), worktrees(a.repo))
    log = S.journal(lo - 3 * 86400, a.journal)
    accepted = readies(a.ships, lo - 30 * 86400, hi, "accepted")
    landings = S.Landings(log, logs.lines(a.builds), a.repo)
    gates = S.gate_runs(log, [x["accepted"] for x in accepted.values()])
    out = {
        "at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "days": a.days,
        "blue": blue(readies(a.ships, lo, hi, "landed"), book, accepted, gates, landings),
        # The same, to acceptance (report 36's ask -> commit / accepted), for every accepted ship: comparable before landing was followed.
        "blue_to_accepted": {k: v for k, v in blue({n: x for n, x in accepted.items() if x["ready"] >= lo}, book, accepted).items() if k != "per_ship"},
        "tokens_per_ask_median": sb.get("tokens_per_ask_median"),
        "limit_hours": sb.get("limit_hours"),
        "asks": sb.get("asks"),
        "failed_ships": sb.get("failed_ships"),
        "window": sb.get("window"),
        "log_span": sb.get("log_span"),
        **({"scoreboard_error": sb["error"]} if "error" in sb else {}),
    }
    try: previous = json.load(open(a.previous)) if a.previous else None
    except Exception: previous = None
    out["stale"] = stale(out, previous)
    b, ba, f = out["blue"], out["blue_to_accepted"], out["failed_ships"] or {}
    c, top = b["coverage"], [f"{k} {v['share_pct']}%" for k, v in list((b.get("split") or {}).items())[:4]]
    old = b.get("old_definitions")
    before = f" (counted as before 12-25: blue {old['total_pct']}%, idle with held {old['idle_and_held_pct']}%)" if old else ""
    sp = out["log_span"] or {}
    over = f" (median of {out['asks']} asks, {sp['from'][5:16]} to {sp['to'][5:16]}, {sp['days']} days)" if sp else ""
    short = f"SHORT LOG (tokens/ask and limit cover {sp['days']} days: the turns log begins inside the window): " if sp.get("short") else ""
    out["line"] = (short + (f"STALE SAMPLE ({out['stale']['why']}): " if out["stale"] else "")
                   + f"{c['matched']}/{c['total']} landed ships tied to an ask; blue {b['total_pct']}% of ask->landed (median {b['median_pct']}%); "
                   f"median minutes: ready {b['median_ready_min']} (less his own part {b.get('median_less_carl_min')}), inference {b['median_inference_min']}, the rest {b['median_overhead_min']}; most time: {', '.join(top) or None}{before}; "
                   f"to accepted {ba['total_pct']}% over {ba['ships']}/{ba['coverage']['total']} (median {ba['median_pct']}%); "
                   f"tokens/ask {out['tokens_per_ask_median']}{over}; limit {out['limit_hours']} h; failed ships {f.get('failed')}/{f.get('runs')}")
    if a.json:
        with open(a.json, "w") as h: json.dump(out, h, indent=1)
    print(out["line"])

if __name__ == "__main__":
    main()
