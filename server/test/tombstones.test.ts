// Tombstones that landed on one line (the laptop's old writer put the newline in a write of its own: summer's
// conversations-deleted.jsonl has five deletes on two such lines) still count.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { conversationCommands, conversationTombstoneStems } from "../commands/conversations";
import { cleanup, tmp } from "./helpers";

describe("tombstones", () => {
  let root = "";
  afterEach(() => cleanup(root));

  it("reads every tombstone of a line that holds several", async () => {
    root = tmp("vctomb-");
    const dir = join(root, ".vault-chat");
    mkdirSync(dir, { recursive: true });
    const glued = '{"id":"a1","ts":1}{"id":"b2","ts":1}{"id":"c3","ts":2}\n\n\n{"id":"d4","ts":3}\nnot json\n';
    writeFileSync(join(dir, "conversations-deleted.jsonl"), glued);
    writeFileSync(join(dir, "schedules-deleted.jsonl"), glued);
    writeFileSync(join(dir, "schedules.jsonl"), '{"id":"b2"}\n{"id":"kept"}\n');
    expect([...conversationTombstoneStems(root)].sort()).toEqual(["a1", "b2", "c3", "d4"]);
    expect(await conversationCommands.schedules_read!({ vault: root } as never, undefined as never)).toEqual(['{"id":"kept"}']);
  });
});
