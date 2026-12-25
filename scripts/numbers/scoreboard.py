#!/usr/bin/env python3
"""Scoreboard: tokens per ask and time per ask, from the box's own logs. READ-ONLY.

Run:  python3 -I scoreboard.py [--since 2026-11-15] [--until 2026-11-22] [--json out.json]

Sources (all read-only):
  <state>/logs/turns.jsonl (.1, .2 …) ev=turn, over the rotated files too (logs.py): one record per agent turn of a vault-chat chat
                                      (main loop only; subagents are filtered out by translate.ts:250)
                                      fields used: at, start, end, ms, mode, via, conv, session, tools[{name,ms}],
                                      status, outcome, error, tokens{in,out,cacheRead,cacheWrite}
  <state>/claude/config/projects/*/<session>/subagents/agent-*.jsonl
                                      Agent-tool workers: assistant messages' message.usage (deduped by message.id)
                                      and timestamps. <session> is turns.jsonl's session without "cc-".
  <state>/work/work.jsonl             ask id -> origin conv, for the box's work-* sessions (via=ledger)
  ~/agent-work/vault-chat/ship-results/*.result + .log
                                      ship runs: start = .log birth time, end = .result mtime, exit=0 accepted.

  log_span in the summary says what the turns log really holds of the window; short: it begins after the window does,
  so every number per ask is over fewer days than asked for.

Definitions:
  ASK      a turn with mode=user and via in {laptop, voice, phone} (Carl's own words), or mode=side via=inline
           (Ctrl+K). Everything else is follow-on work or overhead.
  OWNED    each ask owns every later turn in the same conv up to the next ask there (resume = worker notices,
           wake = ScheduleWake/job end/ship result/limit retry, handoff, ledger work sessions mapped to their origin
           conv through work.jsonl), plus every subagent whose first message falls in that window.
  TOKENS   total = in + out + cacheRead + cacheWrite (what the model processed; what rate limits are spent on),
           fresh = in + out + cacheWrite (what was not a cache hit). Both are reported.
  TIME     span = ask start .. last owned activity. Painted per minute, priority:
             limit   held turn (outcome=held) end .. next turn start in that conv
             carl    AskUser tool time inside a turn
             working any owned turn or subagent message burst (gaps < 5 min joined)
             idle    the rest of the span (waiting on ships, waits, nothing running)
           Failed ships are box-wide (a ship run cannot be tied to one ask from the logs): reported per day.
  OVERHEAD turns no ask owns (via=once one-shots, wakes in convs with no ask yet, side pages) and subagents
           whose session is not a vault-chat chat. Reported, not hidden.
"""
import argparse, bisect, collections, glob, json, os, statistics, sys
from datetime import datetime, timezone

sys.path.append(os.path.dirname(os.path.abspath(__file__)))  # python3 -I leaves it out; last, beside numbers.py
sys.dont_write_bytecode = True
import logs

STATE = "/home/carlwilsn/.local/state/vault-chat-server"
SHIPS = "/home/carlwilsn/agent-work/vault-chat/ship-results"
ASK_VIA = {"laptop", "voice", "phone"}

def ts(s):
    if s is None: return None
    if isinstance(s, (int, float)): return s / 1000.0
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()

def tok(t):
    t = t or {}
    i, o, r, w = (int(t.get(k) or 0) for k in ("in", "out", "cacheRead", "cacheWrite"))
    return {"total": i + o + r + w, "fresh": i + o + w}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", default="2026-11-15")
    ap.add_argument("--until", default="2026-11-23")
    ap.add_argument("--json")
    ap.add_argument("--state", default=STATE); ap.add_argument("--ships", default=SHIPS)  # tests
    a = ap.parse_args()
    globals().update(STATE=a.state, SHIPS=a.ships)
    lo, hi = ts(a.since + "T00:00:00-06:00"), ts(a.until + "T00:00:00-06:00")

    turns = []
    log_from = log_to = None
    for line in logs.lines(f"{STATE}/logs/turns.jsonl"):
        try: r = json.loads(line)
        except Exception: continue
        if r.get("at"):
            log_from = min(log_from or ts(r["at"]), ts(r["at"])); log_to = max(log_to or 0, ts(r["at"]))
        if r.get("ev") != "turn": continue
        s, e = ts(r.get("start")), ts(r.get("end"))
        if s is None or e is None: continue
        if not (lo - 3 * 86400 <= s < hi): continue  # 3 days of lead-in so windows start right
        r["_s"], r["_e"] = s, e
        turns.append(r)
    turns.sort(key=lambda r: r["_s"])

    # work-* sessions -> origin conv
    origin = {}
    wf = f"{STATE}/work/work.jsonl"
    if os.path.exists(wf):
        for line in open(wf):
            try: r = json.loads(line)
            except Exception: continue
            o = (r.get("set") or {}).get("origin")
            if o and r.get("id") not in origin: origin[r["id"]] = o.get("conv")
    def conv_of(r):
        c = str(r.get("conv"))
        if c.startswith("work-"):
            rest = c[5:]
            for aid, oc in origin.items():
                if rest.startswith(aid + "-") and oc: return oc
        return c

    def is_ask(r):
        return (r["mode"] == "user" and r.get("via") in ASK_VIA) or (r["mode"] == "side" and r.get("via") == "inline")

    # asks per conv
    asks = []
    by_conv = collections.defaultdict(list)
    for r in turns:
        if is_ask(r):
            a_ = {"conv": conv_of(r), "start": r["_s"], "via": r["via"], "turn": r["turn"], "intervals": [], "limit": [],
                  "carl": 0.0, "tokens": collections.Counter(), "sub_tokens": collections.Counter(), "turns": 0,
                  "subagents": 0, "modes": collections.Counter(), "last": r["_e"]}
            asks.append(a_)
            by_conv[a_["conv"]].append(a_)
    starts = {c: [x["start"] for x in v] for c, v in by_conv.items()}
    def owner(conv, t):
        v = starts.get(conv)
        if not v: return None
        i = bisect.bisect_right(v, t + 0.5) - 1
        return by_conv[conv][i] if i >= 0 else None

    overhead = collections.Counter()
    overhead_n = collections.Counter()
    session_conv = {}
    conv_turns = collections.defaultdict(list)
    for r in turns:
        c = conv_of(r)
        session_conv[str(r.get("session", "")).replace("cc-", "")] = c
        conv_turns[c].append(r)
        own = owner(c, r["_s"])
        k = tok(r.get("tokens"))
        if own is None:
            if lo <= r["_s"] < hi:
                overhead[f"{r['mode']}/{r.get('via')}"] += k["total"]; overhead_n[f"{r['mode']}/{r.get('via')}"] += 1
            continue
        own["tokens"]["total"] += k["total"]; own["tokens"]["fresh"] += k["fresh"]
        own["turns"] += 1; own["modes"][r["mode"]] += 1
        own["intervals"].append((r["_s"], r["_e"]))
        own["last"] = max(own["last"], r["_e"])
        for t in r.get("tools") or []:
            if isinstance(t, dict) and str(t.get("name", "")).endswith("AskUser"): own["carl"] += (t.get("ms") or 0) / 1000.0
    # limit holds: held turn end .. next turn start in the same conv
    for c, v in conv_turns.items():
        for i, r in enumerate(v):
            if r.get("outcome") == "held":
                nxt = v[i + 1]["_s"] if i + 1 < len(v) else r["_e"]
                own = owner(c, r["_s"])
                if own: own["limit"].append((r["_e"], max(r["_e"], nxt))); own["last"] = max(own["last"], nxt)

    # subagents: Claude Code session id -> vault-chat thread (claude/threads.json) -> conv (turns.jsonl session field)
    thread_conv = {str(r.get("session", "")): conv_of(r) for r in turns}
    try:
        for th, v in json.load(open(f"{STATE}/claude/threads.json")).items():
            if isinstance(v, dict) and v.get("sessionId") and th in thread_conv:
                session_conv[v["sessionId"]] = thread_conv[th]
    except Exception:
        pass
    # older sessions of the same thread: the vault-chat transcript names each Claude session it resumed
    sub_unowned = 0; sub_files = 0
    for f in glob.glob(f"{STATE}/claude/config/projects/*/*/subagents/agent-*.jsonl"):
        if os.path.getmtime(f) < lo: continue
        sess = f.split("/subagents/")[0].rsplit("/", 1)[1]
        seen = {}; times = []
        try:
            for line in open(f, errors="replace"):
                try: r = json.loads(line)
                except Exception: continue
                t = ts(r.get("timestamp")) if r.get("timestamp") else None
                if t: times.append(t)
                m = r.get("message") or {}
                u = m.get("usage") if isinstance(m, dict) else None
                if r.get("type") == "assistant" and u and m.get("id"):
                    seen[m["id"]] = u
        except Exception:
            continue
        if not times: continue
        first = min(times)
        if not (lo <= first < hi): continue
        sub_files += 1
        tot = sum(int(u.get("input_tokens") or 0) + int(u.get("output_tokens") or 0) + int(u.get("cache_read_input_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0) for u in seen.values())
        fresh = sum(int(u.get("input_tokens") or 0) + int(u.get("output_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0) for u in seen.values())
        c = session_conv.get(sess)
        own = owner(c, first) if c else None
        if not own:
            sub_unowned += tot; overhead["subagent/unowned"] += tot; overhead_n["subagent/unowned"] += 1
            continue
        own["sub_tokens"]["total"] += tot; own["sub_tokens"]["fresh"] += fresh; own["subagents"] += 1
        times.sort()
        b0 = times[0]; prev = b0
        for t in times[1:]:
            if t - prev > 300: own["intervals"].append((b0, prev)); b0 = t
            prev = t
        own["intervals"].append((b0, prev))
        own["last"] = max(own["last"], prev)

    # paint time per ask
    def union(iv):
        iv = sorted((s, e) for s, e in iv if e > s)
        out = []
        for s, e in iv:
            if out and s <= out[-1][1]: out[-1] = (out[-1][0], max(out[-1][1], e))
            else: out.append((s, e))
        return out
    def length(iv): return sum(e - s for s, e in iv)
    def minus(a, b):
        out = []
        for s, e in a:
            cur = s
            for bs, be in b:
                if be <= cur or bs >= e: continue
                if bs > cur: out.append((cur, bs))
                cur = max(cur, be)
            if cur < e: out.append((cur, e))
        return out
    rows = []
    for x in asks:
        if not (lo <= x["start"] < hi): continue
        span = max(1.0, x["last"] - x["start"])
        lim = union(x["limit"])
        work = minus(union(x["intervals"]), lim)
        carl = min(x["carl"], length(work))
        working = length(work) - carl
        limit_s = length(lim)
        idle = max(0.0, span - working - carl - limit_s)
        rows.append({"start": datetime.fromtimestamp(x["start"], timezone.utc).isoformat(), "conv": x["conv"], "via": x["via"],
                     "turns": x["turns"], "subagents": x["subagents"], "modes": dict(x["modes"]),
                     "tokens_total": x["tokens"]["total"] + x["sub_tokens"]["total"],
                     "tokens_fresh": x["tokens"]["fresh"] + x["sub_tokens"]["fresh"],
                     "tokens_main": x["tokens"]["total"], "tokens_sub": x["sub_tokens"]["total"],
                     "span_s": span, "working_s": working, "limit_s": limit_s, "carl_s": carl, "idle_s": idle})

    # ships, box-wide
    ships = []
    for f in glob.glob(f"{SHIPS}/*.result"):
        lg = f[:-7] + ".log"
        try:
            import subprocess
            start = float(subprocess.run(["stat", "-c", "%W", lg], capture_output=True, text=True).stdout.strip() or 0) or os.stat(lg).st_ctime
            end = os.path.getmtime(f)
            ok = open(f, errors="replace").readline().strip() == "exit=0"
        except Exception:
            continue
        if lo <= end < hi: ships.append({"name": os.path.basename(f)[:-7], "start": start, "end": end, "ok": ok})

    # What the log holds of the window.
    start, end = max(lo, log_from or hi), min(hi, log_to or lo)
    day = lambda t: datetime.fromtimestamp(t).astimezone().isoformat(timespec="minutes")
    span = {"from": day(start), "to": day(end), "days": round(max(0, end - start) / 86400, 1), "short": log_from is None or log_from > lo}
    out = summarize(rows, overhead, overhead_n, ships, sub_files, a, span)
    if a.json:
        json.dump({"asks": rows, "summary": out}, open(a.json, "w"), indent=1, default=str)

def pct(v, p):
    if not v: return 0
    v = sorted(v); k = max(0, min(len(v) - 1, int(round(p / 100 * (len(v) - 1)))))
    return v[k]

def per_day(rows):
    d = collections.defaultdict(list)
    for r in rows:
        day = datetime.fromisoformat(r["start"]).astimezone().strftime("%m-%d")
        d[day].append(r)
    return {k: {"asks": len(v), "tok_median": statistics.median([x["tokens_total"] for x in v]),
                "tok_sum_M": round(sum(x["tokens_total"] for x in v) / 1e6, 1),
                "span_median_s": round(statistics.median([x["span_s"] for x in v])),
                "working_h": round(sum(x["working_s"] for x in v) / 3600, 1), "limit_h": round(sum(x["limit_s"] for x in v) / 3600, 1),
                "idle_h": round(sum(x["idle_s"] for x in v) / 3600, 1)} for k, v in sorted(d.items())}

def summarize(rows, overhead, overhead_n, ships, sub_files, a, span):
    n = len(rows)
    T = [r["tokens_total"] for r in rows]; F = [r["tokens_fresh"] for r in rows]
    S = [r["span_s"] for r in rows]
    agg = {k: sum(r[k] for r in rows) for k in ("working_s", "limit_s", "carl_s", "idle_s", "span_s", "tokens_total", "tokens_fresh", "tokens_main", "tokens_sub")}
    work_asks = [r for r in rows if r["subagents"] or r["turns"] > 1]
    one = [r for r in rows if not (r["subagents"] or r["turns"] > 1)]
    ov_total = sum(overhead.values())
    fs = [s for s in ships if not s["ok"]]
    out = {
        "window": f"{a.since} .. {a.until} (CST)", "log_span": span,
        "asks": n, "single_turn_asks": len(one), "multi_turn_or_worker_asks": len(work_asks), "subagent_files": sub_files,
        "tokens_per_ask_total": {"median": statistics.median(T) if T else 0, "mean": (sum(T) / n) if n else 0, "p90": pct(T, 90), "sum": sum(T)},
        "tokens_per_ask_fresh": {"median": statistics.median(F) if F else 0, "mean": (sum(F) / n) if n else 0, "p90": pct(F, 90)},
        "tokens_single_turn_median": statistics.median([r["tokens_total"] for r in one]) if one else 0,
        "tokens_worker_asks_median": statistics.median([r["tokens_total"] for r in work_asks]) if work_asks else 0,
        "tokens_main_vs_sub": {"main": agg["tokens_main"], "subagents": agg["tokens_sub"]},
        "time_per_ask_span_s": {"median": statistics.median(S) if S else 0, "p90": pct(S, 90)},
        "time_single_turn_median_s": statistics.median([r["span_s"] for r in one]) if one else 0,
        "time_worker_asks_median_s": statistics.median([r["span_s"] for r in work_asks]) if work_asks else 0,
        "time_split_hours": {k[:-2]: round(agg[k] / 3600, 1) for k in ("working_s", "limit_s", "carl_s", "idle_s")},
        "time_split_share": {k[:-2]: round(100 * agg[k] / max(1, agg["span_s"]), 1) for k in ("working_s", "limit_s", "carl_s", "idle_s")},
        "tokens_per_ask_all_in_mean": round((sum(T) + ov_total) / max(1, n)),
        "per_day": per_day(rows),
        "overhead_tokens": {"sum": ov_total, "share_of_all": round(100 * ov_total / max(1, ov_total + agg["tokens_total"]), 1),
                            "by_kind": {k: [overhead_n[k], v] for k, v in overhead.most_common()}},
        "ships": {"runs": len(ships), "failed": len(fs), "failed_hours": round(sum(s["end"] - s["start"] for s in fs) / 3600, 1),
                  "accepted_hours": round(sum(s["end"] - s["start"] for s in ships if s["ok"]) / 3600, 1)},
    }
    print(json.dumps(out, indent=1, default=str))
    return out

if __name__ == "__main__":
    main()
