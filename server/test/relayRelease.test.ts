// A relay that never answered and is let go of (2026-12-23 11:50:54: the socket a dead relay left behind, ended at
// start-up): RelayProcess.open() went on without a socket, an unhandled rejection ("reading 'setEncoding'").
import { afterAll, describe, expect, it } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { cleanup, tmp } from "./helpers";
import { RelayHost } from "../engine/claude/relay";

const dir = tmp("vcrr-");
afterAll(() => cleanup(dir));

describe("a relay nobody answers on", () => {
  it("is ended with its leftover socket removed, and nothing is thrown behind the caller's back", async () => {
    const thrown: unknown[] = [];
    const seen = (e: unknown) => void thrown.push(e);
    process.on("unhandledRejection", seen);
    const host = new RelayHost(dir);
    writeFileSync(host.sockOf("dead"), "");
    await host.kill("dead");
    expect(existsSync(host.sockOf("dead"))).toBe(false);
    const p = host.attach("gone", 0);
    await expect(p.pause()).rejects.toThrow("the relay is not connected");
    await p.release();
    await new Promise((r) => setTimeout(r, 200));
    process.off("unhandledRejection", seen);
    expect(thrown).toEqual([]);
  });
});
