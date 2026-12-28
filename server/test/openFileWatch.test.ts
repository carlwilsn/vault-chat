// A file on the laptop's screen that changes on the box's disk is announced at once, whoever wrote it
// (server/openFileWatch.ts). 2026-12-12: a page open in the viewer, rewritten by a worker's shell command (and a page
// of another vault than the chat's), kept showing the old version: only the chat's own tool calls were looked at, and
// only for files of the chat's own vault.
import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp, cleanup } from "./helpers";
import { pagesShown } from "../engine/engine";
import { OpenFileWatch, layoutFiles } from "../openFileWatch";
import { LiveEdits } from "../liveEdits";

const root = tmp("vc-openwatch-");
afterAll(() => cleanup(root));

describe("the files on the laptop's screen", () => {
  it("are the kept layouts' vault files: every tile and window, not a web page, not a path outside the vault", () => {
    const layouts = [
      { tiles: [{ tile: "a", file: "Diffusion LM/briefing.html" }, { tile: "b", file: "https://www.skills.sh/" }], currentFile: "Diffusion LM/briefing.html" },
      { window: 2, tiles: [{ tile: "c", file: join(root, "notes", "x.md") }, { tile: "d", file: "/etc/hosts" }, { tile: "e", file: "../other/y.md" }] },
    ];
    expect(layoutFiles(layouts, "research", root)).toEqual([
      { vault: "research", rel: "Diffusion LM/briefing.html", abs: join(root, "Diffusion LM", "briefing.html") },
      { vault: "research", rel: "notes/x.md", abs: join(root, "notes", "x.md") },
    ]);
  });

  it("a write by anyone (no tool call of the chat's) is announced for that file's vault; opening a file, or no change, is not", () => {
    mkdirSync(join(root, "pages"), { recursive: true });
    const page = join(root, "pages", "deck.html");
    const other = join(root, "pages", "other.html");
    writeFileSync(page, "<p>one</p>");
    writeFileSync(other, "<p>other</p>");
    let open = [{ tiles: [{ file: "pages/deck.html" }] }];
    const events: Record<string, unknown>[] = [];
    const live = new LiveEdits({ flush: async () => {}, broadcast: (ev) => events.push(ev), delayMs: 60_000 });
    const w = new OpenFileWatch({ files: () => layoutFiles(open, "research", root), changed: (vault, rel) => live.note(vault, [rel]) });
    w.tick();
    w.tick();
    expect(events).toEqual([]);
    // A worker's shell rewrites the open page.
    writeFileSync(page, "<p>two, longer</p>");
    writeFileSync(other, "<p>not on screen</p>");
    w.tick();
    expect(events).toEqual([{ vault: "research", type: "file_changed", path: "pages/deck.html" }]);
    w.tick();
    expect(events.length).toBe(1);
    // The same size, a later time: still a change.
    const later = new Date(Date.now() + 5000);
    utimesSync(page, later, later);
    w.tick();
    expect(events.length).toBe(2);
    // Another file is opened: read by the laptop then, announced only when it changes after.
    open = [{ tiles: [{ file: "pages/deck.html" }, { file: "pages/other.html" }, { file: "pages/not-yet.html" }] }];
    w.tick();
    expect(events.length).toBe(2);
    writeFileSync(other, "<p>now on screen, changed</p>");
    w.tick();
    expect(events[2]).toEqual({ vault: "research", type: "file_changed", path: "pages/other.html" });
    // A page shown before it is written (read aloud: its worker is at it) is announced as it appears.
    writeFileSync(join(root, "pages", "not-yet.html"), "<p>made</p>");
    w.tick();
    expect(events[3]).toEqual({ vault: "research", type: "file_changed", path: "pages/not-yet.html" });
    live.stop();
  });
});

it("the pages shown in a chat read aloud are watched, also one named in the line before a tool call (kept as thinking)", () => {
  expect(pagesShown([
    { kind: "user", text: "![x](mine.html)" },
    { kind: "thinking", text: "A worker makes it.\n\n![Duck game](.vault-chat/local/pages/duck.html)" },
    { kind: "tool" },
    { kind: "assistant", text: "![Web](https://a.b/c.html) ![Up](../x.html) ![Again](.vault-chat/local/pages/duck.html)" },
  ])).toEqual([".vault-chat/local/pages/duck.html"]);
});
