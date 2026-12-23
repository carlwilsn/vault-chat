#!/usr/bin/env node
// The agent's way to the apps, over the box's routes (server/apps/routes.ts); in the app itself PluginRead and
// PluginAct {plugin: "box:apps"} answer the same (server/model/apps.ts).
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
const [cmd, ...a] = process.argv.slice(2), URL_ = process.env.VC_APPS ?? "http://127.0.0.1:18960";
const call = async (r, b) => { const x = await fetch(`${URL_}/api/v2/apps/${r}`, { method: "POST", body: JSON.stringify(b) }), j = await x.json(); if (x.status !== 200) { console.error(j.error); process.exit(1); } return j; };
const out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 1));
switch (cmd) {
  case "list": out((await call("list", {})).apps.map((x) => `${x.name}: ${x.about}${x.on ? " (runs while closed)" : ""}`).join("\n")); break;
  case "about": { const d = await call("describe", { app: a[0] }); out(`${d.name}: ${d.about}\nstate: ${d.state}\n${d.actions.map((x) => `${x.changes ? "do  " : "read"} ${x.name}(${Object.entries(x.args).map(([k, v]) => `${k}: ${v}`).join("; ")})  ${x.about}`).join("\n")}`); break; }
  case "do": { const r = await call("act", { app: a[0], action: a[1], args: JSON.parse(a[2] ?? "{}"), who: "agent", ...(a[3] ? { file: a[3] } : {}) }); out(r.result ?? "done"); break; }
  case "undo": out((await call("undo", { app: a[0], who: "agent" })).undone.action); break;
  case "open": out((await call("show", /\.\w+$/.test(a[0]) ? { file: a[0] } : { app: a[0] })).shown ? "It is on his screen" : "No window is open to show it"); break;
  case "make": out((await call("make", { name: a[0], about: a[1] ?? "" })).app); break;
  case "check": { const r = await call("check", { app: a[0] }); out(r.ok ? `sound: ${r.actions.join(", ")}` : r.problems.join("\n")); process.exit(r.ok ? 0 : 1); }
  // (the mockup only: Ctrl+K's questions, for an agent beside it) asks <dir> [seconds]: the next one; answer <file> <text>
  case "asks": { mkdirSync(a[0], { recursive: true }); for (const t = Date.now(); Date.now() - t < 1000 * (a[1] ?? 100); await new Promise((r) => setTimeout(r, 50))) { writeFileSync(`${a[0]}/listening`, ""); const f = readdirSync(a[0]).filter((x) => x.endsWith(".json") && !existsSync(`${a[0]}/${x.replace(".json", ".answer")}`)).sort()[0]; if (f) { console.log(`${a[0]}/${f}\n${readFileSync(`${a[0]}/${f}`, "utf8")}`); process.exit(0); } } out("nobody asked"); break; }
  case "answer": writeFileSync(`${a[0]}.tmp`, a[1]); renameSync(`${a[0]}.tmp`, a[0].replace(/\.json$/, ".answer")); break;
  case "guide": out(readFileSync(new URL("./GUIDE.md", import.meta.url), "utf8")); break;
  default: out("list | about <app> | do <app> <action> '{json}' [file] | undo <app> | open <app or file> | make <name> <about> | check <app> | guide");
}
