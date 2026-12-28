// vault-chat's path policy over Claude Code's own file tools.
//
// This is what has to hold before pi can be removed: pi's core tools are what
// enforce the policy today, so if Claude Code is to use its own file tools, the
// same calls must still be refused for the same reasons.
import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CALL_STEP_MS, onCallStep, talkOnly, TALK_ONLY, readOnlyShell, ruleOnToolUse, touchesOf, wallsOf, waitLoopReason } from "../engine/claude/filePolicy";
import { tmp, cleanup } from "./helpers";

const root = tmp("filepolicy");
const vault = join(root, "vault");
const secret = join(root, "other-vault", ".vault-chat");
mkdirSync(join(vault, "notes"), { recursive: true });
mkdirSync(secret, { recursive: true });
writeFileSync(join(vault, "notes", "ok.md"), "fine");
writeFileSync(join(secret, "keys.json"), "{}");
afterAll(() => cleanup(root));

const walls = { cwd: vault, home: root, denyRead: [secret], denyWrite: [secret] };

describe("which paths a tool call touches", () => {
  it("names them, and says which would write", () => {
    expect(touchesOf("Read", { file_path: "notes/ok.md" })).toEqual([{ path: "notes/ok.md", write: false }]);
    expect(touchesOf("Write", { file_path: "notes/new.md" })).toEqual([{ path: "notes/new.md", write: true }]);
    expect(touchesOf("Edit", { file_path: "notes/ok.md" })).toEqual([{ path: "notes/ok.md", write: true }]);
    expect(touchesOf("Glob", { path: "notes" })).toEqual([{ path: "notes", write: false }]);
    // A call that names no path has nothing to check; a shell line is not a path,
    // and the sandbox is what holds Bash in, as it always was.
    expect(touchesOf("TodoWrite", { todos: [] })).toEqual([]);
    expect(touchesOf("Bash", { command: "cat /etc/shadow" })).toEqual([]);
    // A missing or blank path is not a path.
    expect(touchesOf("Read", {})).toEqual([]);
    expect(touchesOf("Read", { file_path: "   " })).toEqual([]);
  });
});

describe("what vault-chat refuses", () => {
  it("lets a call inside the thread's own folder through", () => {
    expect(ruleOnToolUse("Read", { file_path: "notes/ok.md" }, walls)).toBeNull();
    expect(ruleOnToolUse("Write", { file_path: "notes/new.md" }, walls)).toBeNull();
  });

  it("refuses a walled path, reading or writing, and says why", () => {
    const why = ruleOnToolUse("Read", { file_path: join(secret, "keys.json") }, walls);
    expect(typeof why).toBe("string");
    expect(why).toBeTruthy();
    expect(ruleOnToolUse("Write", { file_path: join(secret, "keys.json") }, walls)).toBeTruthy();
    // Another vault's .vault-chat is private however the path is spelled: the
    // decision is on the resolved path, not on how it looks.
    expect(ruleOnToolUse("Read", { file_path: join(vault, "..", "other-vault", ".vault-chat", "keys.json") }, walls)).toBeTruthy();
  });

  it("refuses the whole call when one of its paths is refused", () => {
    expect(ruleOnToolUse("NotebookEdit", { notebook_path: join(secret, "keys.json") }, walls)).toBeTruthy();
  });
});

describe("the deny lists both engines read", () => {
  it("are the sandbox's, plus the private metadata of Carl's own project repos", () => {
    const project = join(root, "project");
    const w = wallsOf({
      denyRead: ["/secrets"],
      denyWrite: ["/secrets"],
      others: () => ["/other-vault/.vault-chat"],
      readOnly: () => [project],
    });
    // A project folder that is Carl's own git repo: the agent works in its clone,
    // so that project's own .vault-chat is his, not the agent's.
    expect(w.denyRead).toEqual(["/secrets", "/other-vault/.vault-chat", join(project, ".vault-chat", "conversations"), join(project, ".vault-chat", "events"), join(project, ".vault-chat", "local")]);
    // Other vaults are hidden from reads; writes are denied the same private paths.
    expect(w.denyWrite).toEqual(["/secrets", join(project, ".vault-chat", "conversations"), join(project, ".vault-chat", "events"), join(project, ".vault-chat", "local")]);
  });

  it("asks nothing of a sandbox that names no extras", () => {
    expect(wallsOf({ denyRead: ["/a"], denyWrite: ["/b"] })).toEqual({ denyRead: ["/a"], denyWrite: ["/b"] });
  });
});

// 2026-11-20: on a live voice call every Bash line was refused, so the agent could not even read a log to answer Carl.
// A line that only reads runs; anything that could write, run another program or leave the box is still held.
describe("the shell on a live call: reading runs, writing is held", () => {
  const reads = [
    "cat server/logs/app.jsonl | tail -50",
    "grep -n 'error' ~/.local/state/vault-chat-server/logs/turns.jsonl | tail -20",
    "ls -la /home/carlwilsn/vc 2>/dev/null",
    "git -C /home/carlwilsn/vc/projects/vault-chat log --oneline -5",
    "git status --short && git diff HEAD~1 --stat",
    "sed -n '1,80p' notes/a.md",
    "find . -name '*.md' -newer x | head",
    "jq '.items | length' a.json",
    "tail -n 100 log.txt | grep -c warn; wc -l log.txt",
    "awk '{print $1}' a.txt | sort | uniq -c",
    "git branch -a",
    "ps aux | grep node",
  ];
  const writesOrRuns = [
    "echo hi > notes/a.md",
    "cat a >> b",
    "sed -i 's/a/b/' notes/a.md",
    "sed -n 'w out.txt' a",
    "rm -rf notes",
    "find . -name x -delete",
    "find . -exec rm {} \\;",
    "git commit -am x",
    "git push agents HEAD",
    "git branch -D old",
    "git config user.name x",
    "curl https://example.com",
    "python3 -c 'print(1)'",
    "node -e 1",
    "cat $(ls)",
    "cat `ls`",
    "xargs rm < list",
    "ls | tee out",
    "sort -o out a",
    "uniq a out",
    "awk '{print > \"f\"}' a",
    "env",
    "printenv",
    "FOO=1 ls",
    "bash -c 'ls'",
    "(cd x; rm y)",
    "cat <<EOF > x\nhi\nEOF",
    "npm install",
    "",
  ];
  it("lines that only read pass", () => {
    for (const c of reads) expect([c, readOnlyShell(c)]).toEqual([c, true]);
  });
  it("lines that write, run another program or leave the box are held", () => {
    for (const c of writesOrRuns) expect([c, readOnlyShell(c)]).toEqual([c, false]);
  });
  it("a live call holds only the talker's own long foreground shell step; writing and workers run as always", () => {
    expect(onCallStep("Bash", { command: "tail -50 logs/app.jsonl" })).toBe(null);
    expect(onCallStep("Bash", { command: "python adam.py" })).toEqual({ command: "python adam.py", timeout: CALL_STEP_MS });
    expect(onCallStep("Bash", { command: "python adam.py", timeout: 5000 })).toBe(null);
    expect(onCallStep("Bash", { command: "npm test", run_in_background: true })).toBe(null);
    expect(onCallStep("Bash", { command: "python adam.py" }, "agent-1")).toBe(null);
    expect(onCallStep("Write", { file_path: "a.md", content: "" })).toBe(null);
    expect(onCallStep("Edit", { file_path: "a.md" })).toBe(null);
  });

  it("refuses a foreground wait on a ship result or a CI run, and only a wait", () => {
    const R = "~/agent-work/vault-chat/ship-results";
    const refused = (command: string, more = {}) => waitLoopReason("Bash", { command, ...more }) !== null;
    const waits = [
      `until [ -e ${R}/x.result ]; do sleep 5; done; cat ${R}/x.result`,
      `until [ -e "${R}/x.result" ]; do :; done`,
      `while [ ! -e ${R}/x.result ]\ndo\n  sleep 5\ndone`,
      `while ! ls ${R}/x.result; do sleep 1; done`,
      `for i in $(seq 100); do [ -e ${R}/x.result ] && break; sleep 1; done; ls ${R}`,
      `cd /a && timeout 600 bash -c 'until [ -e ${R}/x.result ]; do sleep 5; done'`,
      `bash -lc "while ! test -e ${R}/x.result; do sleep 5; done"`,
      `bash <<'E'\nuntil [ -e ${R}/x.result ]; do sleep 5; done\nE`,
      `out="$(until [ -e ${R}/x.result ]; do sleep 5; done; cat ${R}/x.result)"`,
      `sleep 420; cat log; ls -t ${R} | head -3`,
      `sleep 2m && ls ${R}`,
      `sleep $N; ls ${R}`,
      `echo a; sleep 12; echo b; sleep 12; tail ${R}/x.log`,
      `timeout 300 watch -n 5 ls ${R}`,
      `inotifywait -e create ${R}/`,
      `gh run watch 123 -R a/b`,
      `gh pr checks 12 --watch`,
      `until gh run view 1 --json conclusion | grep -q success; do sleep 10; done`,
      `# it doesn't matter\nuntil [ -e ${R}/x.result ]; do sleep 5; done`,
    ];
    expect(waits.filter((c) => !refused(c))).toEqual([]);
    const others = [
      `cat ${R}/x.result`,
      `gh run view 123 --log | tail`,
      `git commit -qm "A chat holds its place while the box answers" && ls ${R}`,
      `git commit -qF - <<'E'\nThe test holds until it is mounted\n\nuntil then nothing\nwhile it waits\nE\nls ${R}`,
      `python3 - <<'E'\nwhile i < n:\n  sleep(1)\nE\ncat ${R}/x.log`,
      `cat > a.mts <<E && node a.mts; tail ${R}/x.log\nwhile (x) await sleep(1500);\nE`,
      `grep -n "sleep\\|until \\|while" server/a.ts; ls ${R}`,
      `find . -name '*.jsonl' | while read f; do head -1 "$f"; done; ls ${R}`,
      `find . | while IFS= read -r f; do echo "$f"; done; ls ${R}`,
      `cat ${R}/worker-watch-true.result; cd wt-worker-watch-true`,
      `journalctl --since "13:50" --until "13:52" | tail; ls ${R}`,
      `kill 12; sleep 2; ps; ls ${R}`,
      `until curl -s localhost:3000; do sleep 1; done`,
    ];
    expect(others.filter((c) => refused(c))).toEqual([]);
    expect(refused(waits[0]!, { run_in_background: true })).toBe(false);
  });
});

describe("a chat read aloud only talks: a worker does the work", () => {
  const act = (plugin: string, action: string, args = {}) => talkOnly("mcp__vault_chat__PluginAct", { plugin, action, args });
  it("reads, searches, navigates and shows", () => {
    for (const [tool, input] of [["Read", { file_path: "/v/a.md" }], ["Grep", { pattern: "x" }], ["WebSearch", { query: "x" }], ["Bash", { command: "ls Lectures | head -5; cat a.md" }], ["mcp__vault_chat__Show", { path: "a.md" }], ["mcp__vault_chat__PdfRead", { path: "a.pdf" }], ["SendMessage", { to: "w", message: "slower" }], ["mcp__canvas__list_courses", {}], ["Write", { file_path: "/v/.vault-chat/visuals/limit.html", content: "" }]] as const)
      expect([tool, talkOnly(tool, input)]).toEqual([tool, null]);
    for (const [p, a] of [["box:workspace", "openInPane"], ["box:chats", "read"], ["box:settings", "set"], ["app/filetree", "laptopRead"], ["app/notes", "view"]]) expect([p, a, act(p!, a!)]).toEqual([p, a, null]);
  });
  it("changes, builds and runs nothing itself", () => {
    for (const [tool, input] of [["Edit", { file_path: "/v/a.md" }], ["Write", { file_path: "/v/.vault-chat/visuals/../../a.md" }], ["NotebookEdit", {}], ["Bash", { command: "sed -i s/teh/the/ a.md" }], ["Bash", { command: "npm test", run_in_background: true }], ["mcp__vault_chat__StartJob", { command: "x" }], ["mcp__gmail__send_message", {}], ["mcp__canvas__submitAssignment", {}]] as const)
      expect([tool, talkOnly(tool, input)]).toEqual([tool, TALK_ONLY]);
    for (const [p, a] of [["app/filetree", "laptopWrite"], ["app/editor", "insertText"], ["box:apps", "do"], ["box:notes", "add"]]) expect([p, a, act(p!, a!)]).toEqual([p, a, TALK_ONLY]);
    expect(act("box:workspace", "webPage", { pane: "app", do: "type", text: "x" })).toBe(TALK_ONLY);
  });
  it("a worker is always a background one, and is held to nothing", () => {
    expect(talkOnly("Agent", { prompt: "p" })).toEqual({ input: { prompt: "p", run_in_background: true } });
    expect(talkOnly("Agent", { prompt: "p", run_in_background: true })).toBe(null);
    expect(talkOnly("Edit", { file_path: "/v/a.md" }, "agent-1")).toBe(null);
  });
});
