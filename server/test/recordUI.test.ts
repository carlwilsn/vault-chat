// RecordUI (server/recordUI.ts): the WebM it writes is a valid one-track VP8 file (EBML header, duration, size,
// a cluster per keyframe, cues), and a real recording — the box's headless browser, steps with real input, encoded
// by the browser itself, no ffmpeg — plays as a video of the right length. The recording is skipped on a machine
// without a browser (findBrowser).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmp, cleanup, ROOT } from "./helpers";
import { webm, record, recordUITool, type Chunk } from "../recordUI";
import { findBrowser } from "../headless";

/** A tiny EBML reader: [id hex, size, offset of data] for each element at one level. */
function children(b: Buffer, from: number, to: number): { id: string; size: number; at: number }[] {
  const out: { id: string; size: number; at: number }[] = [];
  let i = from;
  const vint = (keepMarker: boolean) => {
    const first = b[i]!;
    let len = 1;
    while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
    let v = BigInt(keepMarker ? first : first & (0xff >> len));
    for (let k = 1; k < len; k++) v = (v << 8n) | BigInt(b[i + k]!);
    i += len;
    return { v, len };
  };
  while (i < to) {
    const start = i;
    const id = vint(true);
    const idHex = b.subarray(start, start + id.len).toString("hex");
    const size = Number(vint(false).v);
    out.push({ id: idHex, size, at: i });
    i += size;
  }
  return out;
}

describe("the WebM writer", () => {
  it("writes header, info (duration), the VP8 track, a cluster per keyframe and cues that point at them", () => {
    const frame = (n: number) => Buffer.alloc(50 + n, n);
    const chunks: Chunk[] = [
      { key: true, t: 0, data: frame(1) },
      { key: false, t: 33, data: frame(2) },
      { key: false, t: 66, data: frame(3) },
      { key: true, t: 2100, data: frame(4) },
      { key: false, t: 2133, data: frame(5) },
    ];
    const f = webm(chunks, 640, 360, 2500);
    const top = children(f, 0, f.length);
    expect(top.map((e) => e.id)).toEqual(["1a45dfa3", "18538067"]);
    expect(f.subarray(top[0]!.at, top[0]!.at + top[0]!.size).includes(Buffer.from("webm"))).toBe(true);
    const seg = top[1]!;
    expect(seg.at + seg.size).toBe(f.length);
    const parts = children(f, seg.at, seg.at + seg.size);
    expect(parts.map((e) => e.id)).toEqual(["114d9b74", "1549a966", "1654ae6b", "1f43b675", "1f43b675", "1c53bb6b"]);
    // Duration (float64, ms).
    const info = parts[1]!;
    const dur = children(f, info.at, info.at + info.size).find((e) => e.id === "4489")!;
    expect(f.readDoubleBE(dur.at)).toBe(2500);
    // The track: V_VP8, 640×360.
    const tracks = parts[2]!;
    expect(f.subarray(tracks.at, tracks.at + tracks.size).includes(Buffer.from("V_VP8"))).toBe(true);
    // Clusters: 3 blocks then 2, the first block of each a keyframe at offset 0.
    const blocks = (c: { at: number; size: number }) => children(f, c.at, c.at + c.size).filter((e) => e.id === "a3");
    expect(blocks(parts[3]!).length).toBe(3);
    expect(blocks(parts[4]!).length).toBe(2);
    const b0 = blocks(parts[4]!)[0]!;
    expect([f[b0.at], f.readInt16BE(b0.at + 1), f[b0.at + 3]]).toEqual([0x81, 0, 0x80]);
    const b1 = blocks(parts[4]!)[1]!;
    expect([f.readInt16BE(b1.at + 1), f[b1.at + 3]]).toEqual([33, 0]);
    // Cues: each cluster's position from the segment's data start; the SeekHead points at the cues.
    const cues = children(f, parts[5]!.at, parts[5]!.at + parts[5]!.size);
    const pos = cues.map((cp) => {
      const tp = children(f, cp.at, cp.at + cp.size).find((e) => e.id === "b7")!;
      const cl = children(f, tp.at, tp.at + tp.size).find((e) => e.id === "f1")!;
      return Number(f.readBigUInt64BE(cl.at));
    });
    expect(pos.map((p) => seg.at + p)).toEqual([parts[3]!.at - 12, parts[4]!.at - 12]); // 4-byte id + 8-byte size
    const seek = children(f, parts[0]!.at, parts[0]!.at + parts[0]!.size)[0]!;
    const sp = children(f, seek.at, seek.at + seek.size).find((e) => e.id === "53ac")!;
    expect(seg.at + Number(f.readBigUInt64BE(sp.at))).toBe(parts[5]!.at - 12);
  });
});

const browser = !!findBrowser();

describe.skipIf(!browser)("a real recording", { concurrent: true }, () => {
  let dir: string;
  beforeAll(() => {
    dir = tmp("vc-rec-");
    writeFileSync(
      join(dir, "app.html"),
      `<!doctype html><body style="font:24px system-ui;padding:40px"><h1>Counter</h1><button id="add">Add one</button> <b id="n">0</b>
       <p><input id="who" placeholder="name"></p><p id="hi"></p>
       <script>document.getElementById("add").onclick=function(){var n=document.getElementById("n");n.textContent=+n.textContent+1};
       document.getElementById("who").onkeydown=function(e){if(e.key==="Enter")document.getElementById("hi").textContent="Hello, "+e.target.value}</script></body>`,
    );
  });
  afterAll(() => cleanup(dir));

  it("drives the page with real input, then writes a playable WebM of at least the asked length", async () => {
    const r = await record(dir, {
      url: "app.html",
      out: "proof/counter.webm",
      seconds: 3,
      width: 800,
      height: 600,
      steps: [{ click: "#add" }, { click: { text: "Add one" } }, { type: "Carl", into: "#who" }, { press: "Enter" }, { waitFor: { text: "Hello, Carl" } }, { run: "node -e \"require('fs').writeFileSync('ran.txt','yes')\"" }],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.log.filter((l) => /failed/.test(l))).toEqual([]);
    expect(r.seconds).toBeGreaterThanOrEqual(3);
    expect(r.frames).toBeGreaterThan(3);
    expect(readFileSync(join(dir, "ran.txt"), "utf8")).toBe("yes");
    const f = readFileSync(join(dir, "proof", "counter.webm"));
    expect(f.length).toBe(r.bytes);
    expect(f.subarray(0, 4).toString("hex")).toBe("1a45dfa3");
  });

  // 2026-12-12: a deck called history.replaceState(null, "", "#3") at load. That throws in the app's viewer frame (a
  // sandboxed srcdoc page, no address of its own) and every script after it never ran: blank on the laptop, while the
  // check of the file opened directly drew it. A vault page is checked in the viewer's frame, and the frame's shims
  // (src/pageCompat.ts) make those calls harmless.
  it("a vault page runs in the viewer's sandboxed frame: history.replaceState and localStorage at load do not blank it, and an error names the page's line", async () => {
    writeFileSync(
      join(dir, "deck.html"),
      [
        "<!doctype html>",
        "<html><head><title>Deck</title></head>",
        "<body><h1 id=t></h1><p id=o></p><button id=boom>boom</button>",
        "<script>",
        'history.replaceState(null, "", "#3");',
        'history.pushState({ a: 1 }, "", "#4");',
        'localStorage.setItem("k", "kept"); sessionStorage.setItem("s", "1"); document.cookie = "c=1";',
        'var sandboxed = "?"; try { sandboxed = String(window.origin); } catch (e) {}',
        'document.getElementById("t").textContent = "Screen " + location.hash;',
        'document.getElementById("o").textContent = "origin " + sandboxed + " store " + localStorage.getItem("k") + " state " + JSON.stringify(history.state);',
        'document.getElementById("boom").onclick = function () { notDefinedAnywhere(); };',
        "</script></body></html>",
      ].join("\n"),
    );
    const r = await record(dir, { url: "deck.html", out: "proof/deck.webm", seconds: 1, width: 640, height: 480, steps: [{ waitFor: { text: "Screen #4" } }, { click: "#boom" }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.log.filter((l) => /failed/.test(l))).toEqual([]);
    expect(r.log[0]).toMatch(/deck\.html in the viewer's frame/);
    expect(r.text).toContain('origin null store kept state {"a":1}');
    expect(r.errors.join("\n")).toMatch(/notDefinedAnywhere is not defined[\s\S]*line 11:/);
    expect(r.errors.filter((e) => !/notDefinedAnywhere/.test(e))).toEqual([]);
  });

  it("a page of another registered vault is a vault page too; a file outside every vault opens as a browser opens it", async () => {
    const other = tmp("vc-rec-other-");
    const page = "<!doctype html><title>x</title><body><p id=o></p><script>history.replaceState(null,'','#2');document.getElementById('o').textContent='drawn '+String(window.origin)</script>";
    writeFileSync(join(other, "page.html"), page);
    try {
      const inVault = await record(dir, { url: join(other, "page.html"), out: "proof/other.webm", seconds: 1, width: 640, height: 480 }, dir, false, [dir, other]);
      expect(inVault).toMatchObject({ ok: true, text: "drawn null" });
      expect(inVault.ok && inVault.log[0]).toMatch(/^page\.html in the viewer's frame/);
      const outside = await record(dir, { url: join(other, "page.html"), out: "proof/outside.webm", seconds: 1, width: 640, height: 480 }, dir, false, [dir]);
      expect(outside.ok && outside.log[0]).toMatch(/^opened file:.*page\.html$/);
    } finally {
      cleanup(other);
    }
  });

  it("refuses what it can't record, with why", async () => {
    expect(await record(dir, { url: "ftp://x" })).toMatchObject({ ok: false, error: expect.stringMatching(/http/) });
    expect(await record(dir, { url: "app.html", out: "../outside.webm" })).toMatchObject({ ok: false, error: expect.stringMatching(/inside the vault/) });
    expect(await record(dir, { url: "app.html", out: "x.gif" })).toMatchObject({ ok: false, error: expect.stringMatching(/\.mp4 or \.webm/) });
  });

  it("the tool: the recorder runs as a child process and the agent gets the path to put in its reply", async () => {
    // As the box runs it (`vault-chat-server.mjs record-ui`), with tsx standing in for the bundle.
    const entry = [process.execPath, "--import", pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "esm", "index.mjs")).href, join(__dirname, "recordEntry.mts")];
    const text = await recordUITool(null, dir, { url: "app.html", out: ".vault-chat/visuals/tool.webm", seconds: 2, width: 640, height: 480 }, { entry });
    expect(text).toMatch(/^Every step ran\. Recorded \d+(\.\d)? s \(640×480, \d+ frames, \d+ KB\): \.vault-chat\/visuals\/tool\.webm\. Put it in your reply as !\[what it shows\]\(\.vault-chat\/visuals\/tool\.webm\)/);
    expect(existsSync(join(dir, ".vault-chat", "visuals", "tool.webm"))).toBe(true);
    expect(text).toContain("Page errors: none.");
    expect(text).toMatch(/Screenshots \(read them to see the result\): \.vault-chat\/visuals\/tool\.png/);
    expect(text).toContain("Counter");
  });

  it("tests a UI like a person: an app inside a same-origin iframe (the preview harness), a Ctrl shortcut, a screenshot, page errors, a failing assertion", async () => {
    writeFileSync(
      join(dir, "inner.html"),
      `<!doctype html><body style="font:20px system-ui"><button id="go">Open palette</button><div id="pal" hidden>Palette open</div>
       <script>document.getElementById("go").onclick=function(){console.error("clicked: a logged error");};
       addEventListener("keydown",function(e){if(e.ctrlKey&&e.key==="k"){e.preventDefault();document.getElementById("pal").hidden=false;}});</script></body>`,
    );
    writeFileSync(join(dir, "shell.html"), `<!doctype html><body style="margin:0"><h3>shell</h3><iframe src="inner.html" style="width:600px;height:300px;border:0;margin-left:40px"></iframe></body>`);
    // Served over http on loopback, as a dev server is (file:// pages are not same-origin with each other).
    const { createServer } = await import("node:http");
    const srv = createServer((req, res) => {
      const f = join(dir, (req.url ?? "/").split("?")[0]!.replace(/^\/+/, "") || "shell.html");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      try {
        res.end(readFileSync(f));
      } catch {
        res.end("");
      }
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", () => ok()));
    const port = (srv.address() as { port: number }).port;
    const r = await record(dir, { url: `http://localhost:${port}/shell.html`, out: "proof/ui", seconds: 2, width: 800, height: 500, steps: [{ click: { text: "Open palette" } }, { press: "Control+K" }, { waitFor: { text: "Palette open" } }, { shot: "palette" }, { waitFor: { text: "Never there" }, timeout: 800 }, { click: "#go" }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.failed).toBe(true);
    expect(r.log.slice(1, 4)).toEqual([expect.stringMatching(/^click .* ok$/), "press \"Control+K\" ok", expect.stringMatching(/^waitFor .*Palette open.* ok$/)]);
    expect(r.log.find((l) => /failed/.test(l))).toMatch(/step 5 .*Never there.*did not appear/);
    expect(r.errors.join(" | ")).toContain("clicked: a logged error");
    expect(r.shots.length).toBe(2);
    for (const f of r.shots) expect(readFileSync(f).subarray(1, 4).toString()).toBe("PNG");
    // No extension: MP4 (H.264) when this browser has the encoder, else WebM.
    expect(r.path).toMatch(/proof[\\/]ui\.(mp4|webm)$/);
    const head = readFileSync(r.path).subarray(0, 12);
    if (r.path.endsWith(".mp4")) expect(head.subarray(4, 8).toString()).toBe("ftyp");
    srv.close();
  });
});
