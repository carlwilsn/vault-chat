// The line a ship's result leaves in the chat says how it ended, by the ship's own title (Carl 12-22: "choose a better
// look" for "Ship result for newchat-drag is in").
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp, cleanup } from "./helpers";
import { shipRequestTitle } from "../engine/claude/backend";
import { shipShown } from "../engine/engine";

const root = tmp("vcship-");
afterAll(cleanup);

describe("a ship's line in the chat", () => {
  const s = { name: "newchat-drag", request: "The New chat button drags out to a tile", result: "/x", since: 0, thread: "t" };
  it("says shipped or failed, with the title; the name when there is none", () => {
    expect(shipShown(s, "exit=0\nbranch=agent/x\nAccepted 1b974968")).toBe("Shipped to main: The New chat button drags out to a tile");
    expect(shipShown(s, "exit=1\nbranch=agent/x")).toBe("Ship failed: The New chat button drags out to a tile");
    expect(shipShown(s, "exit=0\nSLOW CHECKS FAILED AFTER ACCEPTANCE")).toBe("Shipped to main, but its slow checks failed: The New chat button drags out to a tile");
    expect(shipShown(s, null)).toBe("No ship result after 6 h: The New chat button drags out to a tile");
    expect(shipShown({ ...s, request: undefined }, "exit=0")).toBe("Shipped to main: newchat-drag");
  });
  it("the title comes from the queued request, or from where the watcher moved it", () => {
    const req = join(root, "ship-requests", "a.req");
    const result = join(root, "ship-results", "a.result");
    for (const d of ["ship-requests", "ship-results"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(req, "agent/a\nThe title\n");
    expect(shipRequestTitle(req, result)).toBe("The title");
    renameSync(req, join(root, "ship-results", "a.taken"));
    expect(shipRequestTitle(req, result)).toBe("The title");
    rmSync(join(root, "ship-results", "a.taken"));
    expect(shipRequestTitle(req, result)).toBe("");
  });
});
