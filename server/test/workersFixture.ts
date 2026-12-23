// A made-up set of agents, written as the files the real ones leave (transcripts, notices, chats, ship results): the
// tests' cases and the mockup's made-up village are the same ones, read by the same code as the box's own.
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export const SESSION = "11111111-1111-4111-8111-111111111111", GONE = "22222222-2222-4222-8222-222222222222";
const MIN = 60_000;
export function madeUp(dir: string, now: number) {
  const o = { configDir: join(dir, "config"), threads: join(dir, "threads.json"), events: [join(dir, "events")], ships: join(dir, "ships"), alive: [SESSION] };
  const proj = join(o.configDir, "projects", "-demo");
  for (const d of [o.events[0]!, o.ships, join(proj, SESSION, "subagents"), join(proj, GONE, "subagents")]) mkdirSync(d, { recursive: true });
  const iso = (ago: number) => new Date(now - ago * MIN).toISOString();
  const use = (ago: number, id: string, name: string, input: object) => ({ type: "assistant", timestamp: iso(ago), message: { role: "assistant", content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" } });
  const back = (ago: number, id: string, content = "ok") => ({ type: "user", timestamp: iso(ago), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
  const says = (ago: number, text: string) => ({ type: "assistant", timestamp: iso(ago), message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
  const start = (ago: number) => ({ type: "user", timestamp: iso(ago), message: { role: "user", content: "Do it" } });
  const notes: object[] = [];
  const put = (id: string, title: string, lines: object[], session = SESSION) => {
    const f = join(proj, session, "subagents", `agent-${id}.jsonl`);
    writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    writeFileSync(f.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({ description: title }));
    const at = Date.parse((lines.at(-1) as any).timestamp) / 1000;
    utimesSync(f, at, at);
  };
  const told = (id: string, ago: number, status: string, summary: string) => notes.push({ type: "user", timestamp: iso(ago), message: { role: "user", content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>` } });
  const ship = (name: string, ago: number, result: string, landed?: number) => {
    writeFileSync(join(o.ships, `${name}.result`), result); utimesSync(join(o.ships, `${name}.result`), (now - ago * MIN) / 1000, (now - ago * MIN) / 1000);
    if (landed != null) { writeFileSync(join(o.ships, `${name}.landed`), "ok"); utimesSync(join(o.ships, `${name}.landed`), (now - landed * MIN) / 1000, (now - landed * MIN) / 1000); }
  };
  const asked = (name: string) => `submitted /x/ship-requests/${name}.req (agent/${name} @ abc123)`;
  put("a01", "Draw the trail map", [start(24), use(23, "t1", "Read", { file_path: "/x/map/trails.json" }), back(23, "t1"), use(0.2, "t2", "Bash", { description: "Draw the north loop and check the labels" })]);
  put("a02", "Measure the snow depth charts", [start(40), use(3, "t1", "Bash", { description: "Run the long comparison over five winters" })]);
  put("a03", "Fix the lift timetable", [start(55), use(19, "t1", "Bash", { description: "Rebuild the timetable from the lift company's page" })]);
  put("a04", "Search as you type", [start(70), use(9, "t1", "Bash", { description: "Hand the change in" }), back(9, "t1", asked("search")), use(4, "t2", "Bash", { description: "Wait for the checks" })]);
  put("a05", "Dark mode for the recipe page", [start(95), use(50, "t1", "Bash", { description: "Hand the change in" }), back(50, "t1", asked("dark")), says(31, "The recipe page now follows the light or dark setting.")]);
  told("a05", 31, "completed", "Agent \"Dark mode\" completed"); ship("dark", 40, "exit=0\nbranch=agent/dark\npushed=yes\n", 36);
  put("a06", "Tidy the photo names", [start(35), use(30, "t1", "Edit", { file_path: "/x/photos/names.csv" }), back(30, "t1"), says(12, "214 photos now have the day in their name.")]);
  told("a06", 12, "completed", "Agent \"Tidy\" completed");
  put("a07", "Import the old recipes", [start(60), use(45, "t1", "Read", { file_path: "/x/old/recipes.xml" }), back(45, "t1")], GONE);
  const write = () => writeFileSync(join(proj, `${SESSION}.jsonl`), notes.map((n) => JSON.stringify(n)).join("\n") + "\n");
  write();
  writeFileSync(join(proj, `${GONE}.jsonl`), "");
  writeFileSync(o.threads, JSON.stringify({ t1: { sessionId: SESSION }, t2: { sessionId: GONE } }));
  writeFileSync(join(o.events[0]!, "c1.jsonl"), JSON.stringify({ type: "meta", patch: { threadId: "t1", title: "Winter trip", project: "Ski club" } }) + "\n");
  writeFileSync(join(o.events[0]!, "c2.jsonl"), JSON.stringify({ type: "meta", patch: { threadId: "t2", title: "Family cookbook", project: "Cookbook" } }) + "\n");
  return { ...o, write, put, told, use, back, says, start, asked, ship };
}
