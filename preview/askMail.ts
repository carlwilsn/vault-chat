// TEST HOOKUP, not the product: asks sent from a note, answered by agents somebody else runs, through a folder.
//   new/<id>.json            an ask nobody has. Claimed by renaming it to claimed/<id>.<who>.json: a rename has one winner.
//   claimed/<id>.<who>.json  its mtime is the answerer's heartbeat; LEASE without one and the ask goes back to new/
//   rpc/<rid>.json           {op: put|python|say, id, who, …} from an answerer, answered in rpc/<rid>.out.json
//   idle/<who>               touched while an answerer waits.   closed: tells answerers to stop.   events.jsonl: every step, timed
// Only this side frees, checks and closes a claim, one step at a time, so an answer that comes too late is refused.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RULES, type AskJob } from "../server/livenote/ask";

const HOW = `

IN THIS TEST the app cannot see your searches, so tell it, with the same command you answer with. This is part of the job: a link it has not heard of is refused.
  looking <id> <what>          before each search. It says when another ask has it: then run looked-up <id> and use that.
  found <id> <url> <words>     for each search result you use: the figure it gave, in a few words. Not opened.
  opened <id> <url> <words>    only after you really opened that page and saw it there.
  unused <id> <url> <why>      a page you opened and leave out, and why. Log what you opened also when you do not use it.
  nothing <id>                 you looked, and the note needs nothing.`;
export function askMail(dir: string, o: { lease?: number; unclaimed?: number } = {}): (j: AskJob) => Promise<void> {
  const lease = o.lease ?? 120_000, unclaimed = o.unclaimed ?? 300_000, at = (...p: string[]) => join(dir, ...p);
  for (const d of ["new", "claimed", "rpc", "idle", "done"]) mkdirSync(at(d), { recursive: true });
  for (const d of ["new", "claimed", "rpc"]) for (const f of readdirSync(at(d))) rmSync(at(d, f)); // of an app that is gone
  writeFileSync(at("rules.txt"), RULES + HOW);
  const write = (f: string, v: unknown) => (writeFileSync(`${f}.tmp`, JSON.stringify(v)), renameSync(`${f}.tmp`, f));
  const log = (id: string, ev: string, more: object = {}) => appendFileSync(at("events.jsonl"), JSON.stringify({ at: Date.now(), id, ev, ...more }) + "\n");
  type Live = AskJob & { end: (e?: Error) => void; since: number; who: string | null; freed: number };
  const live = new Map<string, Live>();
  const claims = () => readdirSync(at("claimed")).flatMap((f) => ((m) => (m ? [{ f, id: m[1]!, who: m[2]! }] : []))(/^(.+)\.([a-z0-9]+)\.json$/.exec(f)));
  const idle = () => readdirSync(at("idle")).filter((w) => Date.now() - statSync(at("idle", w)).mtimeMs < 3000).length;
  const close = (j: Live, e?: Error) => {
    live.delete(j.id);
    rmSync(at("new", `${j.id}.json`), { force: true });
    for (const c of claims()) if (c.id === j.id) renameSync(at("claimed", c.f), at("done", c.f));
    j.end(e);
  };
  const rpc = async (f: string) => {
    const r = JSON.parse(readFileSync(at("rpc", f), "utf8")) as { op: string; id: string; who: string; code?: string; text?: string; how?: string; url?: string; edit?: Record<string, unknown> };
    rmSync(at("rpc", f));
    const back = (v: object) => write(at("rpc", f.replace(/\.json$/, ".out.json")), v), j = live.get(r.id);
    if (!j || !claims().some((c) => c.id === r.id && c.who === r.who)) return log(r.id, "refused", { who: r.who, op: r.op }), back({ ok: false, gone: true, error: "This ask is no longer yours (stopped, finished, or given to another after silence). Drop it and wait for the next." });
    if (r.op === "say") return j.say(String(r.text ?? "").slice(0, 80)), back({ ok: true });
    if (r.op === "looking") { const same = j.looking(String(r.text ?? "")); return log(r.id, same ? "looking again" : "looking", { who: r.who, text: r.text, ...(same ? { same } : {}) }), back({ ok: true, out: same ? `Another ask here is on this, or was: ${same}. Run "looked-up ${r.id}" to see what is known, and only look for what is missing.` : "ok" }); }
    if (r.op === "looked") return j.saw(r.how === "opened" ? "opened" : "search", String(r.url ?? ""), String(r.text ?? "")), log(r.id, "looked", { who: r.who, how: r.how, url: r.url }), back({ ok: true });
    if (r.op === "known") return back({ ok: true, out: j.known() || "Nothing yet." });
    if (r.op === "unused") return j.unused(String(r.url ?? ""), String(r.text ?? "")), log(r.id, "unused", { who: r.who, url: r.url, text: r.text }), back({ ok: true });
    if (r.op === "nothing") return j.nothing(), log(r.id, "got", { who: r.who, nothing: true }), back({ ok: true }), close(j);
    if (r.op === "python") {
      const t = Date.now();
      j.say("trying it in Python");
      const out = await j.python(String(r.code ?? "")).catch((e) => String(e));
      return log(r.id, "python", { who: r.who, ms: Date.now() - t }), back({ ok: true, out });
    }
    const error = await j.put(r.edit as never);
    log(r.id, error ? "bad edit" : "got", { who: r.who, ...(error ? { error } : {}) });
    back(error ? { ok: false, error } : { ok: true, ...(j.ran() ? { out: "It is in the note; its code ran cleanly first. Wait for the next ask." } : {}) });
    if (!error) close(j);
  };
  setInterval(() => {
    for (const f of readdirSync(at("rpc"))) if (/^[^.]+\.json$/.test(f)) void rpc(f).catch((e) => console.error("ask mail:", e));
    for (const c of claims()) {
      const j = live.get(c.id);
      if (!j) { rmSync(at("claimed", c.f)); continue; }
      if (j.who !== c.who) (j.who = c.who), j.say("thinking");
      if (Date.now() - statSync(at("claimed", c.f)).mtimeMs < lease) continue;
      log(c.id, "freed", { who: c.who });
      (j.who = null), (j.since = Date.now());
      if (++j.freed >= 3) close(j, new Error("three answerers went silent on it"));
      else renameSync(at("claimed", c.f), at("new", `${c.id}.json`)), j.say("waiting for somebody to take it");
    }
    for (const j of [...live.values()]) {
      if (j.stopped()) log(j.id, "stopped"), close(j);
      else if (!j.who && existsSync(at("new", `${j.id}.json`)) && Date.now() - j.since > unclaimed) log(j.id, "nobody"), close(j, new Error("nobody took it"));
    }
  }, 50).unref();
  return (j) => new Promise<void>((ok, no) => {
    live.set(j.id, { ...j, since: Date.now(), who: null, freed: 0, end: (e) => (e ? no(e) : ok()) });
    j.say("waiting for somebody to take it");
    log(j.id, "new", { ask: j.ask, idle: idle(), open: live.size });
    write(at("new", `${j.id}.json`), { id: j.id, prompt: j.prompt });
  });
}
