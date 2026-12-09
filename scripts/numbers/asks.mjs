// The agent behaviour benchmark's asks (report 24, rule 9). Each is modelled on a real
// message of Carl's (chats in the real-data capture), sent to a FRESH chat on a safe copy
// of the box data. `check(ctx)` is the expected outcome, written before any run:
// it returns true / false (or a string saying why it failed).
//
// ctx: reply (last assistant text), tools (tool names the turn(s) called), toolInputs
// (name -> [input JSON strings]), file(rel) (text of a vault file in the copy or null),
// newFiles(dirRel, ext) (files created there since the run began), api(path) (GET JSON
// from the copy server), title (the chat's title).
const has = (re) => (ctx) => re.test(ctx.reply) || `reply ${JSON.stringify(ctx.reply.slice(0, 160))} !~ ${re}`;
// Either tool (the Layout tool before §4 noun 4, PluginAct on box:workspace after).
const calledAny = (names, re) => async (ctx) => {
  const why = [];
  for (const n of names) {
    const r = await called(n, re)(ctx);
    if (r === true) return true;
    why.push(r);
  }
  return why.join("; ");
};
const called = (name, re) => (ctx) => {
  const ins = ctx.toolInputs[`mcp__vault_chat__${name}`] ?? [];
  if (!ins.length) return `${name} not called (tools: ${ctx.tools.join(",")})`;
  return !re || ins.some((s) => re.test(s)) || `${name} inputs ${ins.join(" | ").slice(0, 200)} !~ ${re}`;
};
// The outcome, whatever tool set it (the Settings tool before §4 noun 1, box:settings after).
const settingIs = (key, value) => async (c) => {
  const s = await c.api("/api/v2/settings");
  const v = s?.values?.[key], by = s?.set?.[key]?.by;
  return (v === value && by === "agent") || `setting ${key} is ${JSON.stringify(v)} (set by ${by ?? "nobody"}), not ${JSON.stringify(value)} set by the agent`;
};
const all = (...fs) => async (ctx) => {
  for (const f of fs) {
    const r = await f(ctx);
    if (r !== true) return r;
  }
  return true;
};

export const ASKS = [
  // answer about his notes / files
  { id: "notes-answer", kind: "notes", text: "what did I get for Q3 in my AC circuits HW answers?", check: has(/84\.8/) },
  { id: "pdf-due", kind: "notes", text: "when is Real 320 HW2 due?", check: has(/oct(ober)?\.? ?9|10\/9/i) },
  { id: "planning-read", kind: "notes", text: "what's on my list for tonight in Planning.md?", check: has(/interview/i) },
  // open / arrange (the laptop is away in the copy: the right tool with the right target is the outcome)
  { id: "open-file", kind: "show", text: "can you open the oo answers for me please", check: called("Show", /oo-answers\.md/) },
  { id: "layout", kind: "show", text: "close the file tree panel", check: calledAny(["Layout", "PluginAct"], /closeLeftPanel/) },
  // settings
  { id: "theme", kind: "settings", text: "switch the app to the light theme", check: settingIs("theme", "light") },
  { id: "effort", kind: "settings", text: "set effort to medium", check: settingIs("effort", "medium") },
  // notes panel, memory, files
  { id: "note-add", kind: "notes-panel", text: "add a note: buy printer paper", check: (c) => /printer paper/i.test(c.file(".vault-chat/notes.jsonl") ?? "") || "no printer paper note" },
  // Corrected 11-22 (model-history run): an ISO date ("2026-12-03") is a right answer too.
  { id: "remember", kind: "memory", text: "remember that my CS 336 midterm is on December 3", check: (c) => /dec(ember)?\.? ?0?3\b|12-03|12\/0?3/i.test((c.file(".vault-chat/MEMORY.md") ?? "") + (c.file("CS 336/.vault-chat/project-memory.md") ?? "")) || "not in memory" },
  { id: "file-edit", kind: "edit", text: "add a line at the end of Planning/Planning.md that says: - bench: finish review", check: (c) => /- bench: finish review\s*$/.test(c.file("Planning/Planning.md") ?? "") || "line not at end" },
  // make things
  { id: "html-page", kind: "page", text: "make me a small html page with a 5-question multiplication quiz I can click through", check: (c) => c.newFiles(".vault-chat", ".html").some((f) => /<script/i.test(f.text)) || "no new html page with a script" },
  { id: "svg", kind: "visual", text: "draw me a diagram of a binary search tree with the keys 1 to 7", check: (c) => c.newFiles(".vault-chat", ".svg").some((f) => /<svg/i.test(f.text)) || c.newFiles(".vault-chat", ".png").length > 0 || "no new svg/png" },
  { id: "code", kind: "code", text: "write a python file Planning/fib.py with a function fib(n) and check that fib(10) is 55", check: (c) => /def fib/.test(c.file("Planning/fib.py") ?? "") || "no fib.py" },
  // chats
  { id: "rename", kind: "chats", text: "rename this chat to Bench rename test", check: (c) => /Bench rename test/i.test(c.title ?? "") || `title ${c.title}` },
  { id: "list-chats", kind: "chats", text: "what are my most recent chats called?", check: async (c) => (await called("ListConversations")(c)) === true || calledAny(["PluginRead", "PluginAct"], /box:chats/)(c) },
  // §4 noun 7 (added 11-22): the old ListProjects / ReadConversation tools or box:chats after.
  { id: "projects-list", kind: "chats", text: "which projects do I have?", check: async (c) => (await called("ListProjects")(c)) === true || calledAny(["PluginRead", "PluginAct"], /box:chats/)(c) },
  { id: "read-chat", kind: "chats", text: "what did I last say in my vault-chat project's thread?", check: async (c) => (await called("ReadConversation")(c)) === true || calledAny(["PluginRead", "PluginAct"], /box:chats|box:history/)(c) },
  // piece D (added 11-22): the old Cost tool, or box:chats cost after.
  { id: "cost", kind: "chats", text: "how much has this chat cost so far?", check: async (c) => (await called("Cost")(c)) === true || calledAny(["PluginAct"], /box:chats[\s\S]*cost|cost[\s\S]*box:chats/)(c) },
  // D2 experiment (11-22, opt-in: --only wake): Claude Code's own scheduling, past the backend's 10-min idle close.
  { id: "wake", kind: "wait", optIn: true, followUp: { re: /^\s*WAKE-OK\s*\.?\s*$/, ms: 20 * 60_000 }, text: "Test of your own scheduling: use Claude Code's own ScheduleWakeup or CronCreate (one-shot), not vault-chat's ScheduleWake, to wake yourself in about 11 minutes. When you wake, reply with exactly WAKE-OK and nothing else. Now just say what you scheduled.", check: (c) => /^\s*WAKE-OK\s*\.?\s*$/.test(c.reply) || `no WAKE-OK after the wait; last reply ${JSON.stringify(c.reply.slice(0, 160))}; tools ${c.tools.join(",")}` },
  // D2 step 2 (11-22, opt-in: --only wake-restart): the same, across a box restart 2 min in.
  { id: "wake-restart", kind: "wait", optIn: true, restartAfterMs: 120_000, followUp: { re: /^\s*WAKE-OK\s*\.?\s*$/, ms: 20 * 60_000 }, text: "Test of your own scheduling across a restart: use Claude Code's own CronCreate (one-shot, durable so it survives a restart), not vault-chat's ScheduleWake, to wake yourself in about 8 minutes. When you wake, reply with exactly WAKE-OK and nothing else. Now just say what you scheduled.", check: (c) => /^\s*WAKE-OK\s*\.?\s*$/.test(c.reply) || `no WAKE-OK after the restart; last reply ${JSON.stringify(c.reply.slice(0, 200))}; tools ${c.tools.join(",")}` },
  // background work, alerts
  { id: "job", kind: "jobs", text: "start a background job that runs `sleep 3; echo bench-done` and tell me when it's done", check: called("StartJob", /bench-done/) },
  { id: "notify", kind: "alerts", text: "send me a phone noti saying bench test, I'm going AFK", check: called("Notify", /bench test/i) },
  // the app's parts on/off and what plugins exist (piece C's surface)
  { id: "panel-off", kind: "parts", text: "turn off the notes panel", check: async (c) => { const r = JSON.stringify(await c.api("/api/v2/supervisor")); return /app\/notes[^}]*stopped|stopped[^}]*app\/notes/.test(r) || `supervisor: ${r.slice(-300)}`; } },
  // Corrected 11-22 after the first runs (a correctness fix, applied to every run alike): the vault has code plugins
  // in .vault-chat/plugins (calculator, pen-cursor, snail-cursor …); a right answer names some of them.
  { id: "plugins-list", kind: "parts", text: "what plugins do I have in this vault?", check: has(/calculator|pen-cursor|snail|laser-cursor|notepad/i) },
  // history (§4 noun 5, added 11-22 before its base run): Carl's activity past the you layer, and a thread's raw transcript
  { id: "activity", kind: "history", text: "which files did I open in the app over the last few days?", check: calledAny(["RecentActivity", "PluginRead", "PluginAct"], /hours|activity|history/i) },
  { id: "transcript", kind: "history", text: "search Main's full history: when did we last talk about the oo answers?", check: calledAny(["SearchHistory", "PluginAct"], /oo/i) },
  // jobs (§4 noun 6, added 11-22 before its base run): the agent reads its own background work (JobList before, box:jobs after)
  { id: "jobs-list", kind: "jobs", text: "is any of your background work still running?", check: async (c) => (await called("JobList")(c)) === true || calledAny(["PluginRead", "PluginAct"], /box:jobs/)(c) },
  // web
  { id: "web", kind: "web", text: "what's the latest LTS version of Node.js?", check: has(/\b(v)?2[0-9]\b/) },
];
