// ask-mail.mjs <folder> <who> <command>: an answerer's side of askMail.ts. Text and code come on stdin.
//   looking <id> <what you are about to look up>   (says when another ask has it)   looked-up <id>   (what is known by now)
//   opened <id> <url> <what it said>   found <id> <url> <what the search result said>   nothing <id>
//   rules | wait [seconds] | say <id> <words> | python <id> | insert <id> <afterLine> | replace <id> <start> <end> | delete <id> <start> <end>
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
const [dir, who, cmd, ...a] = process.argv.slice(2), at = (...p) => join(dir, ...p), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!/^[a-z0-9]+$/.test(who ?? "")) throw new Error("who: lower-case letters and digits");
const log = (id, ev, more = {}) => appendFileSync(at("events.jsonl"), JSON.stringify({ at: Date.now(), id, ev, who, ...more }) + "\n");
const mine = () => readdirSync(at("claimed")).filter((f) => f.endsWith(`.${who}.json`));
const beat = () => { for (const f of mine()) try { utimesSync(at("claimed", f), new Date(), new Date()); } catch {} };
const show = (f) => { const j = JSON.parse(readFileSync(f, "utf8")); console.log(`ID ${j.id}\n\n${j.prompt}`); };
beat();
const rules = readFileSync(at("rules.txt"), "utf8"), read = at("done", `rules.${who}.txt`), fresh = () => existsSync(read) && readFileSync(read, "utf8") === rules;
if (cmd === "rules") { writeFileSync(read, rules); console.log(rules); process.exit(0); }
if (cmd === "wait") {
  const had = mine()[0];
  if (had) { console.log("You still hold this one. Finish it first."); show(at("claimed", had)); process.exit(0); }
  for (const end = Date.now() + Number(a[0] ?? 100) * 1000; Date.now() < end; await sleep(100)) {
    if (existsSync(at("closed"))) { console.log("CLOSED. No more asks: you are done."); process.exit(0); }
    writeFileSync(at("idle", who), "");
    for (const f of readdirSync(at("new")).filter((f) => f.endsWith(".json")).sort()) {
      const to = at("claimed", f.replace(/json$/, `${who}.json`));
      try { utimesSync(at("new", f), new Date(), new Date()); renameSync(at("new", f), to); } catch { continue; } // another was first
      log(f.slice(0, -5), "claimed");
      rmSync(at("idle", who), { force: true });
      if (!fresh()) { writeFileSync(read, rules); console.log(`THE RULES ARE NOW:\n${rules}\n`); }
      show(to);
      process.exit(0);
    }
  }
  rmSync(at("idle", who), { force: true });
  console.log("NOTHING YET. Run wait again.");
} else {
  const id = a[0], input = /^(say|delete|looking|looked-up|opened|found|unused|nothing)$/.test(cmd) ? "" : readFileSync(0, "utf8"), n = (i) => { const v = Number(a[i]); if (!Number.isInteger(v)) throw new Error("line numbers, please"); return v; };
  const m = cmd === "say" ? { op: "say", text: a.slice(1).join(" ") } : cmd === "looking" ? { op: "looking", text: a.slice(1).join(" ") } : cmd === "looked-up" ? { op: "known" } : cmd === "nothing" ? { op: "nothing" } : cmd === "unused" ? { op: "unused", url: a[1], text: a.slice(2).join(" ") }
    : cmd === "opened" || cmd === "found" ? { op: "looked", how: cmd === "opened" ? "opened" : "search", url: a[1], text: a.slice(2).join(" ") }
    : cmd === "python" ? { op: "python", code: input }
    : cmd === "insert" ? { op: "put", edit: { action: "insert", newText: input, afterLine: n(1) } }
    : cmd === "replace" ? { op: "put", edit: { action: "replace", newText: input, startLine: n(1), endLine: n(2) } }
    : cmd === "delete" ? { op: "put", edit: { action: "delete", startLine: n(1), endLine: n(2) } } : null;
  if (!m) throw new Error(`no such command: ${cmd}`);
  const rid = randomUUID(), f = at("rpc", `${rid}.json`), out = at("rpc", `${rid}.out.json`);
  if (m.op === "put") log(id, "put");
  writeFileSync(`${f}.tmp`, JSON.stringify({ ...m, id, who }));
  renameSync(`${f}.tmp`, f);
  for (const end = Date.now() + 110_000; !existsSync(out); await sleep(30)) { beat(); if (Date.now() > end) { console.log("No reply from the app. Try once more."); process.exit(1); } }
  const r = JSON.parse(readFileSync(out, "utf8"));
  rmSync(out);
  console.log(r.ok ? r.out ?? (m.op === "put" ? "It is in the note. Wait for the next ask." : "ok") : `NOT DONE: ${r.error}`);
}
