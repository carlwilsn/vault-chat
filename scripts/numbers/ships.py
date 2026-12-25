"""Which ask each ship answers, and where its time went (numbers.py). READ-ONLY.

THE MATCH. A ship is tied to its ask by what ran, never by where a transcript lies or who wrote last:
  submit   the Bash call that ran `bin/submit <worktree> <name>` (a brief or a grep that only names it does not count),
           in a chat or in a worker of it. A session copied into another vault's folder is one session (newest copy).
  start    the first call, in that chat or its workers, that names the ship's branch or worktree (in a worktree another
           ship was submitted from before: its branch). In a worker: the instruction it came from (its launch; once the worker has
           submitted something, the chat's later message to it).
  ask      Carl's last message the chat had by then. It starts when he SENT it, not when a busy chat got to it. His
           messages carry "[Carl, on <where>]", after the sections (rules, project, ...) that changed.
A ship with no such ask is skipped with the step that failed.

THE SPLIT. Every second of ask -> ready is in exactly one part, the first that holds:
  landing     accepted -> ready, less the wait for his OK
  carl        the Ready card is up and nothing of the box's is pending (-> his laptop runs it), or an open AskUser
  gate        a run of the ship gate for it, failed runs too
  queue       submitted -> the gate starts
  inference   the model answers for this ship (request -> last chunk)
  tools       a command of this ship runs, in the foreground or the background, and the model waits
  dispatch    before the work's first response, and from a worker's launch to its first request
  other_work  the agent that holds the ship is on something else
  held        nobody works on the ship, and its chat or another of its workers is at something: it is behind that work
  idle        its turn is over, or silent for over 3 minutes, and nothing in the chat runs (how much of it his next message ended
              is kept beside it: it may have waited for him, or lain forgotten; the transcript does not say)
  unattributed  the rest
"Its" work: a call naming the ship's branch, worktree or name takes the transcript's focus; it stays until a call names
another's, or a message about something else comes in.
"""
import bisect, glob, json, os, re, subprocess
from datetime import datetime

PARTS = ["inference", "tools", "dispatch", "queue", "gate", "landing", "held", "idle", "carl", "other_work", "unattributed"]
SILENT = 180  # an open turn with no request and no command for longer is a dead one, not overhead

CARL = re.compile(r"^\[Carl, on [^\]\n]+\]", re.M)
NOT_CARL = re.compile(r"\s*(<(task-notification|agent-message|system-reminder)|\[SYSTEM NOTIFICATION|Another Claude|This session is being|The coordinator sent)")
SUBMIT = re.compile(r"""bin/submit["']?\s+("[^"\n]+"|'[^'\n]+'|[^\s"'|;&<>]+)\s+["']?([A-Za-z0-9][\w.-]*)["']?\s+(?=["'$\w])""")
ALIAS = re.compile(r"(?<![\w/])agent/[\w.-]*\w|\bwt-[\w.-]*\w")
ADDED = re.compile(r"worktree add\b([^\n;&|]*)")
OTHER_CHAT = re.compile(r"(?:^|>\s*|\n)(?:clear\. )?From (?:the chat \"[^\"\n]*\" \()?([0-9a-f]{8}-[0-9a-f]{3})\)?[:.]")
TOOL_USE_ID = re.compile(r"<tool-use-id>([^<\s]+)</tool-use-id>")

def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()

def text_of(c):
    if isinstance(c, str): return c
    return " ".join(x.get("text", "") for x in (c or []) if isinstance(x, dict) and x.get("type") == "text")

def where(before, wt):
    """A submit's worktree as a path: $PWD is the last cd of the command so far, $W its own W=…; as written when unknown."""
    name = wt.strip("${}") if wt.startswith("$") else None
    if not name: return wt
    found = re.findall(r"\bcd\s+[\"']?([^\s\"';&|]+)" if name == "PWD" else rf"\b{re.escape(name)}=[\"']?([^\s\"';&|]+)", before)
    return found[-1] if found and not found[-1].startswith("$") else wt

def is_carl(text):
    """A message of Carl's own: its surface line, first or after the turn's changed sections (<rules>, <project ...>)."""
    if NOT_CARL.match(text): return False
    m = CARL.search(text)
    return bool(m) and (m.start() == 0 or text.lstrip().startswith("<"))

# ---------------------------------------------------------------- intervals

def merge(ivs):
    out = []
    for a, b in sorted(ivs):
        if b <= a: continue
        if out and a <= out[-1][1]: out[-1][1] = max(out[-1][1], b)
        else: out.append([a, b])
    return out

def cut(ivs, holes):
    """(inside, outside) of ivs against holes; both merged."""
    holes = merge(holes); inside, outside = [], []
    for a, b in merge(ivs):
        for x, y in holes:
            if y <= a: continue
            if x >= b: break
            if x > a: outside.append([a, x])
            inside.append([max(a, x), min(b, y)])
            a = max(a, y)
            if a >= b: break
        if a < b: outside.append([a, b])
    return inside, outside

def length(ivs):
    return sum(b - a for a, b in merge(ivs))

# ---------------------------------------------------------------- transcripts

class Transcript:
    """One transcript's requests, responses, calls and messages, in time order."""
    def __init__(self, path, key):
        self.path, self.key = path, key
        self.events = []          # (t, kind, data)
        self.calls = {}           # id -> {t, name, text, end, msg}
        self.submits = []         # {t, name, wt, call, ok, end}
        self.messages = []        # {t (heard), sent, kind: carl|chat (its own chat, to a worker)|other chat|note, text}
        self.launch_id = None
        if "/subagents/" in path:
            try: self.launch_id = json.load(open(path[:-6] + ".meta.json")).get("toolUseId")
            except Exception: pass
        self.read()

    @property
    def root(self):
        return self.key.split("/")[0]

    def read(self):
        for line in open(self.path, errors="replace"):
            if not any(k in line for k in ('"type":"api-request"', '"type":"assistant"', '"type":"user"', '"type":"queued_command"')): continue
            try: j = json.loads(line)
            except Exception: continue
            if not j.get("timestamp"): continue
            t, ty = ts(j["timestamp"]), j.get("type")
            if ty == "api-request": self.events.append((t, "req", None))
            elif ty == "assistant":
                m = j.get("message") or {}
                self.events.append((t, "asst", (m.get("id"), m.get("stop_reason"))))
                for x in m.get("content") or []:
                    if isinstance(x, dict) and x.get("type") == "tool_use": self.call(t, x, m.get("id"))
            elif ty == "user": self.user(t, j)
            elif ty == "attachment" and (j.get("attachment") or {}).get("type") == "queued_command":
                a = j["attachment"]
                self.message(t, text_of(a.get("prompt")), a.get("origin"), ts(a["timestamp"]) if isinstance(a.get("timestamp"), str) else t)
        self.events.sort(key=lambda e: e[0])
        self.no_requests = not any(k == "req" for _, k, _ in self.events)
        if self.no_requests: self.add_requests()

    def add_requests(self):
        """A forked worker's transcript has no api-request lines (since 12-25 13:30): each response's request is put where
        the transcript last moved before it. Where both are written they are 0.02 s apart (median of 6142, p95 0.26 s), and
        inference counted this way came out 6% higher over 82 transcripts (median one 1%)."""
        out, seen, last = [], set(), None
        for e in self.events:
            if e[1] == "asst" and e[2][0] not in seen:
                seen.add(e[2][0])
                if last is not None: out.append((last, "req", "placed"))
            out.append(e)
            if e[1] in ("res", "msg", "asst"): last = e[0]
        self.events = out

    def call(self, t, x, msg):
        i = x.get("input") or {}
        cmd = str(i.get("command") or "")
        self.calls[x["id"]] = {"t": t, "name": str(x.get("name")), "text": cmd or json.dumps(i), "end": None, "msg": msg}
        self.events.append((t, "call", x["id"]))
        if x.get("name") == "Bash":
            for m in SUBMIT.finditer(cmd):
                self.submits.append({"t": t, "name": m[2], "wt": where(cmd[:m.start()], m[1].strip("\"'")), "call": x["id"], "ok": None, "end": None})

    def user(self, t, j):
        c = (j.get("message") or {}).get("content")
        results = [x for x in c if isinstance(x, dict) and x.get("type") == "tool_result"] if isinstance(c, list) else []
        for r in results:
            k = self.calls.get(r.get("tool_use_id"))
            if k: k["end"] = t
            out = text_of(r.get("content"))
            for s in self.submits:
                if s["call"] == r.get("tool_use_id"): s["ok"] = f"/{s['name']}.req (" in out; s["end"] = t
        if results: self.events.append((t, "res", None)); return
        text = text_of(c)
        if text.startswith("[Request interrupted"): self.events.append((t, "stop", None)); return
        if j.get("isMeta") and not j.get("origin"): return
        if not text.strip() or text.startswith("This session is being continued"): return
        self.message(t, text, j.get("origin"), j["sentAtMs"] / 1000 if j.get("sentAtMs") else t)

    def message(self, t, text, origin, sent):
        k = origin.get("kind") if isinstance(origin, dict) else None
        kind = "chat" if k in ("coordinator", "peer") else "carl" if not k and is_carl(text) else "note"
        if kind == "note" and not NOT_CARL.match(text) and OTHER_CHAT.search(text): kind = "other chat"
        # A background command has ended when its notice comes in.
        for i in TOOL_USE_ID.findall(text) if kind == "note" else []:
            if self.calls.get(i, {}).get("name") == "Bash": self.calls[i]["end"] = t
        self.messages.append({"t": t, "sent": min(sent, t), "kind": kind, "text": text})
        self.events.append((t, "msg", len(self.messages) - 1))

def load(projects, since):
    """{session or session/agent: Transcript} written since `since`. A vault move copies a session: its newest copy."""
    best = {}
    for f in glob.glob(f"{projects}/*/*.jsonl") + glob.glob(f"{projects}/*/*/subagents/*.jsonl"):
        parts = f[len(projects) + 1:-6].split("/")
        key = parts[1] if len(parts) == 2 else f"{parts[1]}/{parts[3]}"
        try: at = (os.path.getmtime(f), os.path.getsize(f))
        except OSError: continue
        if key not in best or at > best[key][0]: best[key] = (at, f)
    newest = {}
    for key, (at, _) in best.items():
        r = key.split("/")[0]; newest[r] = max(at[0], newest.get(r, 0))
    # A chat is read whenever one of its workers is new enough.
    return {key: Transcript(f, key) for key, (at, f) in best.items() if at[0] >= since or ("/" not in key and newest[key] >= since)}

# ---------------------------------------------------------------- the match

def added(text):
    """(branch, folder) of each `worktree add` in a command that names both (-b agent/x <path>, in either order)."""
    for m in ADDED.finditer(text) if "worktree add" in text else ():
        words = [w.strip("\"'`,") for w in m[1].split()]
        branch = next((w for w in words if re.fullmatch(r"agent/[\w.-]*\w", w)), None)
        folder = next((os.path.basename(w.rstrip("/")) for w in words if re.match(r"[/~$.]", w) and "/" in w), "")
        if branch and re.fullmatch(r"\w[\w.-]{4,}\w", folder) and folder != "vault-chat": yield branch, folder

class Book:
    """Every transcript, the submits in them, and which names go together (a branch, its worktree, its ship)."""
    def __init__(self, transcripts, worktrees=None):
        self.all = transcripts
        self.by_name, self.workers, self.read, self.at_work = {}, {}, {}, {}
        self.worktrees = {b: set(w) for b, w in (worktrees or {}).items()}  # branch -> folder names
        self.odd = set()  # worktree folders not called wt-…
        for tr in transcripts.values():
            for s in tr.submits: self.by_name.setdefault(s["name"], []).append((tr, s))
            if tr.launch_id: self.workers.setdefault(tr.root, []).append(tr)
            for c in tr.calls.values():
                for branch, folder in added(c["text"]):
                    if not folder.startswith("wt-"): self.odd.add(folder)
                    self.worktrees.setdefault(branch, set()).add(folder)
        known = sorted(set(self.by_name) | self.odd, key=len, reverse=True)
        self.known = re.compile(r"(?<![\w-])(" + "|".join(map(re.escape, known)) + r")(?![\w-])") if known else None

    def busy(self, tr):
        """When a transcript had a turn open or a command running, whatever for."""
        if tr.key not in self.at_work:
            nothing = {"root": None, "ask": {"t": None}, "instruction": None, "lane": [], "names": set()}
            self.at_work[tr.key] = merge(iv for ivs in activity(tr, nothing, self).values() for iv in ivs)
        return self.at_work[tr.key]

    def named(self, text):
        """Every branch, worktree and ship a text names."""
        if text not in self.read:
            self.read[text] = frozenset(ALIAS.findall(text)) | frozenset(self.known.findall(text) if self.known else ())
        return self.read[text]

    def match(self, name, ready, accepted):
        """The ship's submits, ask and transcripts, or {"skip": why}. accepted: {ship: {branch, accepted}}, every one known."""
        branch = (accepted.get(name) or {}).get("branch")
        hits = [(tr, s) for tr, s in self.by_name.get(name, []) if s["t"] < ready]
        if not hits: return {"skip": "no transcript ran bin/submit for it"}
        good = [h for h in hits if h[1]["ok"]] or hits
        tr, last = max(good, key=lambda h: h[1]["t"])
        root = self.all.get(tr.root)
        if not root: return {"skip": f"its worker's chat {tr.root[:8]} has no transcript"}
        # Its branch and the folder it was submitted from (else the one the branch was made in).
        names = ({branch} if branch else set()) | ({os.path.basename(s["wt"].rstrip("/")) for _, s in good if "/" in s["wt"]} or self.worktrees.get(branch, set()))
        family = [root] + self.workers.get(root.key, [])
        # A branch or folder used again: what was done before its last other ship was submitted is not this ship's, and in
        # a folder that has moved on to a new branch the work starts where that branch is first named.
        used = [s["t"] for n in accepted if n != name for _, s in self.by_name.get(n, []) if s["ok"] is not False and s["t"] < last["t"] and (accepted[n]["branch"] == branch or os.path.basename(s["wt"].rstrip("/")) in names)]
        since = max(used, default=0)
        touched = lambda these: [(min(t), x) for x in family for t in [[c["t"] for c in x.calls.values() if since <= c["t"] <= last["t"] and self.named(c["text"]) & these]] if t]
        lane = [x for _, x in touched(names)]
        first, by = min((used and touched({branch})) or touched(names), key=lambda v: v[0], default=(last["t"], tr))
        via, at, instruction = "chat", first, None
        if by is not root:
            launch = root.calls.get(by.launch_id)
            if not launch: return {"skip": f"the launch of its worker is not in chat {root.key[:8]}"}
            via, at = "worker", launch["t"]
            done = min((s["t"] for s in by.submits if s["ok"] is not False and s["name"] != name and s["t"] < first), default=None)
            later = [x for x in by.messages if x["kind"] == "chat" and done and done < x["t"] <= first and not re.search(r"\bship result|\bresult (for|is in)\b|exit=0", x["text"][:300])]
            if later:
                asked = next(x for x in later if x["t"] > later[-1]["t"] - 2)  # several can be heard at once: the first sent
                instruction = asked["t"]
                words = json.dumps(re.sub(r"^The coordinator sent[^\n]*\n", "", asked["text"]).strip()[:60])[1:-1]
                via, at = "message to its worker", max((c["t"] for c in root.calls.values() if c["name"] == "SendMessage" and c["t"] <= instruction and words in c["text"]), default=asked["sent"])
        carl = [x for x in root.messages if x["kind"] == "carl"]
        heard = [x for x in carl if x["t"] <= at]
        if not heard: return {"skip": f"chat {root.key[:8]} has no message of Carl's before the work began ({len(carl)} later, {len(root.messages)} messages in all)"}
        ask = max(heard, key=lambda x: x["t"])
        asked = [x for x in root.messages if x["kind"] == "other chat" and ask["t"] < x["t"] <= at]
        if asked: return {"skip": f"asked for by another chat ({OTHER_CHAT.search(asked[-1]['text'])[1]}), not by a message of Carl's in its own"}
        lane = [x for x in family if x is root or x is tr or x in lane]
        return {"ask": ask, "via": via, "began": at, "instruction": instruction, "root": root, "submitter": tr,
                "submits": sorted((s for _, s in good), key=lambda s: s["t"]), "names": names | {name}, "lane": lane}

# ---------------------------------------------------------------- the split

def responses(tr, placed=True):
    """[start, end] per API response: its request to its last chunk. placed=False: only requests the transcript wrote."""
    out, req = {}, None
    for t, kind, d in tr.events:
        if kind == "req": req = t if placed or d != "placed" else req
        elif kind == "asst" and d[0]: out[d[0]] = [out[d[0]][0] if d[0] in out else req if req is not None else t, t]
    return list(out.values())

def activity(tr, m, book):
    """What a transcript did for the ship m, as [start, end]s: responses, commands, AskUser, open turns, and other work."""
    out = {"inference": [], "tools": [], "carl": [], "open": [], "other": []}
    is_root = tr is m["root"]
    lane_launch = {x.launch_id for x in m["lane"] if x.launch_id}
    launch = min((tr.calls[i]["t"] for i in lane_launch if i in tr.calls and tr.calls[i]["t"] >= m["ask"]["t"]), default=None) if is_root else None
    def mine(focus, t):
        if focus is None: return not is_root  # a worker's launch brief, or the instruction this ship came from
        if focus == ("carl", m["ask"]["t"]): return launch is None or t < launch
        return isinstance(focus, frozenset) and bool(focus & m["names"])
    of_response = {}  # a response belongs to what its own calls name
    for c in tr.calls.values():
        of_response[c["msg"]] = of_response.get(c["msg"], frozenset()) | book.named(c["text"])
    running = merge([c["t"], c["end"]] for c in tr.calls.values() if c["end"])
    begins = [a for a, _ in running]
    def quiet(a, b):
        """Whether nothing of this transcript ran in most of (a, b)."""
        i = bisect.bisect_right(begins, a) - 1
        return b - a > SILENT and b - max(a, running[i][1] if i >= 0 else a) > SILENT
    focus = ("before",) if is_root else None
    call_focus, resp, req, open_at, last = {}, {}, None, None, None
    def shut(end):  # the open turn up to here was for what the focus is
        nonlocal open_at
        if open_at is not None: out["open" if mine(focus, open_at) else "other"].append([open_at, end])
        open_at = None
    for t, kind, d in tr.events:
        # The turn went silent (a dead process): not open meanwhile. A request that got its answer was not silent.
        if open_at is not None and last is not None and not (req is not None and kind == "asst") and quiet(last, t):
            shut(last); open_at = t
        last = t
        if kind == "msg":
            x = tr.messages[d]
            if open_at is not None: shut(t); open_at = t
            if x["kind"] == "carl": focus = ("carl", x["t"])
            elif x["kind"] == "note":
                about = next((call_focus[i] for i in TOOL_USE_ID.findall(x["text"]) if i in call_focus), None) or book.named(x["text"][:600])
                if about or is_root: focus = about or ("note", t)
            elif is_root: focus = book.named(x["text"]) or ("chat", t)
            elif m["instruction"] == x["t"]: focus = None
            elif m["instruction"] is not None and focus is None: focus = ("before",)
            if open_at is None: open_at = t
        elif kind == "req":
            req = t
            if open_at is None: open_at = t
        elif kind == "asst":
            i, stop = d
            if of_response.get(i) and of_response[i] != focus:
                a = resp[i][0] if i in resp else req if req is not None else t
                if open_at is not None and a > open_at: shut(a); open_at = a
                focus = of_response[i]
            resp[i] = (resp[i][0] if i in resp else req if req is not None else t, t, focus); req = None
            if stop in ("end_turn", "stop_sequence"):
                shut(t)
        elif kind == "stop":
            shut(t); req = None
        elif kind == "call":
            call_focus[d] = frozenset(m["names"]) if d in lane_launch else focus
    shut(last)
    if m["instruction"] is not None and not is_root:  # work before the instruction was for something else
        resp = {i: (a, b, ("before",) if f is None and b < m["instruction"] else f) for i, (a, b, f) in resp.items()}
    for a, b, f in resp.values(): out["inference" if mine(f, a) else "other"].append([a, b])
    for i, c in tr.calls.items():
        if c["end"] is None or c["name"] == "Agent": continue
        own = mine(call_focus.get(i), c["t"])
        out["other" if not own else "carl" if c["name"].endswith("AskUser") else "tools"].append([c["t"], c["end"]])
    return out

def split(m, ready, accepted, gates, landing, book, trace=None):
    """Seconds per part of [ask sent, ready]. gates: the box's gate runs; landing: {card, box, laptop} times (Landings.of)."""
    ask = m["ask"]["sent"]
    left, out = [[ask, ready]], dict.fromkeys(PARTS, 0.0)
    def take(part, ivs):
        nonlocal left
        inside, left = cut(left, ivs)
        out[part] += length(inside)
        if trace is not None: trace.append((part, inside))
    # After acceptance: his OK is all it waits for once the card is up and the box runs its part.
    up = max((t for t in (landing.get("card"), landing.get("box")) if t), default=None) if landing.get("card") else None
    laptop = landing.get("laptop")
    if up and laptop and laptop > max(up, accepted): take("carl", [[max(up, accepted), laptop]])
    take("landing", [[accepted, ready]])
    # Each submit's gate run: the first one that ends after it, up to the next submit.
    subs, runs, queued = m["submits"], [], []
    for i, s in enumerate(subs):
        until = subs[i + 1]["t"] if i + 1 < len(subs) else accepted
        mine = [(a, b) for a, b in gates if a > s["t"] - 2 and a < until]  # a run already going is another ship's
        run = next(([max(a, s["t"]), min(b, until)] for a, b in (mine[-1:] if i + 1 == len(subs) else mine)), None)
        if not run or run[1] <= run[0]: continue
        runs.append(run); queued.append([min(s["end"] or s["t"], run[0]), run[0]])
    acts = {x.key: activity(x, m, book) for x in m["lane"]}
    every = lambda k: [iv for a in acts.values() for iv in a[k]]
    behind = length(cut(cut(every("inference"), runs + queued)[0], [[ask, accepted]])[0])
    take("gate", runs); take("queue", queued)
    take("carl", every("carl")); take("inference", every("inference")); take("tools", every("tools"))
    waits = [[ask, min((a for a, _ in every("inference") if a >= m["ask"]["t"] - 1), default=ask)]]
    for x in m["lane"]:
        c = m["root"].calls.get(x.launch_id) if x.launch_id else None
        first = next((t for t, k, _ in x.events if k == "req"), None)
        if c and first: waits.append([c["t"], first])
    take("dispatch", waits)
    take("other_work", acts[m["submitter"].key]["other"])
    # Nobody has a turn open for it, but the chat's other workers go on (a command running, a turn open, on anything).
    family = [m["root"]] + book.workers.get(m["root"].key, [])
    rest, _ = cut(left, [[ask, ready]])
    _, shut = cut(rest, every("open"))
    take("held", cut(shut, [iv for x in family for iv in book.busy(x)])[0])
    # Nobody has a turn open.
    _, shut = cut(left, every("open"))
    said = [x["t"] for x in m["root"].messages if x["kind"] == "carl"]
    by_him = [iv for iv in shut if any(abs(t - iv[1]) < 1 for t in said)]
    take("idle", shut); take("unattributed", list(left))
    return {"parts": out, "runs": len(runs), "submits": len(subs), "behind_gate": behind, "card": landing.get("card"), "until_him": length(by_him)}

# ---------------------------------------------------------------- the box's own record of gate runs and landings

def journal(since, path=None):
    """The user journal's ship and landing lines since `since`, as (t, text); none when there is no journal."""
    if path: text = open(path, errors="replace").read()
    else:
        try: text = subprocess.run(["journalctl", "--user", "--no-pager", "-o", "short-unix", "--since", f"@{int(since)}"], capture_output=True, text=True, errors="replace", timeout=120).stdout
        except Exception: return []
    out = []
    for l in text.splitlines():
        head, _, rest = l.partition(" ")
        if "simple-ship" not in rest and "[core] " not in rest and "now running box build" not in rest: continue
        try: out.append((float(head), rest))
        except ValueError: continue
    return out

def gate_runs(lines, results=()):
    """[start, end] of each gate run: the ship service's runs, cut where a result was written (one run ships several)."""
    runs, at = [], None
    for t, l in lines:
        if "Starting Run simple-ship" in l: at = t
        elif at and re.search(r"(Finished|Failed to start) Run simple-ship", l):
            cuts = sorted({r for r in results if at < r < t - 5})
            runs += [[a, b] for a, b in zip([at] + cuts, cuts + [t])]; at = None
    return runs

class Landings:
    """When each accepted commit's card could show, the box's server ran it and the laptop ran it."""
    def __init__(self, lines, builds, repo):
        self.repo, self.seen = repo, {}
        self.cards = [(t, m[1]) for t, l in lines for m in [re.search(r"\[core\] built core \w+ \(main (\w+)\)", l)] if m]
        self.boxes = [(t, m[1]) for t, l in lines for m in [re.search(r"now running box build (\w+)", l)] if m]
        self.laptop = []
        for l in builds:  # the lines of host-builds.jsonl
            try:
                j = json.loads(l)
                if j.get("host") == "laptop" and (j.get("core") or {}).get("commit"): self.laptop.append((ts(j["at"]), j["core"]["commit"]))
            except Exception: continue
        self.laptop.sort()

    def has(self, sha, rev):
        if (sha, rev) not in self.seen:
            self.seen[sha, rev] = rev.startswith(sha) or sha.startswith(rev) or subprocess.run(["git", "-C", self.repo, "merge-base", "--is-ancestor", sha, rev], capture_output=True).returncode == 0
        return self.seen[sha, rev]

    def of(self, sha, parts, accepted):
        """parts: the .landed file's text ("laptop core", "box server")."""
        first = lambda rows: next((t for t, rev in rows if t >= accepted - 120 and self.has(sha, rev)), None)
        out = {}
        if "laptop core" in parts: out["card"], out["laptop"] = first(self.cards), first(self.laptop)
        if "box server" in parts: out["box"] = first(self.boxes)
        return out
