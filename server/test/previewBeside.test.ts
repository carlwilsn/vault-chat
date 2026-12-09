import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { previewBeside, previewTreeOf } from "../previewBeside";

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), "vc-preview-beside-"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "preview"));
  writeFileSync(join(root, "preview/serve.mjs"), "");
  mkdirSync(join(root, "src/plugins"), { recursive: true });
  writeFileSync(join(root, "src/main.tsx"), "");
  mkdirSync(join(root, "server"));
  return root;
}

describe("the standing preview beside the model", () => {
  it("a frontend file of a vault-chat tree names the tree; server code and other files do not", () => {
    const root = tree();
    expect(previewTreeOf(join(root, "src/plugins/Title.tsx"))).toBe(root);
    expect(previewTreeOf(join(root, "src/index.css"))).toBe(root);
    expect(previewTreeOf(join(root, "server/http.ts"))).toBeNull();
    expect(previewTreeOf(join(root, "src/notes.md"))).toBeNull();
    expect(previewTreeOf(join(tmpdir(), "elsewhere/src/App.tsx"))).toBeNull();
  });

  it("opens the tree on the first edit and says its address once per agent; no standing preview, nothing", async () => {
    const root = tree();
    const asked: string[] = [];
    const srv = createServer((req, res) => {
      asked.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ url: "http://localhost:1499/w-0123abcd/" }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const first = await previewBeside({ who: "t/a1", cwd: root, file: "src/plugins/Title.tsx" }, port);
      expect(first).toContain("http://localhost:1499/w-0123abcd/?scenario=");
      expect(asked[0]).toBe(`/api/open?tree=${encodeURIComponent(root)}`);
      expect(await previewBeside({ who: "t/a1", cwd: root, file: "src/main.tsx" }, port)).toBe("");
      expect(await previewBeside({ who: "t/a2", cwd: root, file: "src/main.tsx" }, port)).toContain("w-0123abcd");
      expect(await previewBeside({ who: "t/a3", cwd: root, file: "server/x.ts" }, port)).toBe("");
    } finally {
      srv.close();
    }
    expect(await previewBeside({ who: "t/a4", cwd: root, file: "src/main.tsx" }, port)).toBe("");
  });
});
