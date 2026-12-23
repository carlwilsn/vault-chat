// "Can you visualize for me?" on the laptop: the answer appears where he is
// talking — a real diagram (an SVG the agent wrote into .vault-chat/visuals/)
// inline in the chat reply, through the chat's own image renderer (ChatImage),
// not ASCII art and not a send to the iPad across the room
// (server/engine/prompt.ts "Visuals", server/boardGuard.ts).
import BROWSER_APP from "../../apps/Browser/app.json?raw";
import MOCKUP_APP from "../../apps/Mockup/app.json?raw";
import type { BuildCtx, Scenario, Step } from "./types";
import type * as W from "./world";
// What the real model (GPT-6.1 Sol, the box's throwaway instance, 2026-10-26) wrote and replied for this ask.
import REAL_SVG from "./visual-real-model.svg?raw";
// The sample mockup: the app's composer with its real classes, linking the app's stylesheet (src/inlineHtml.ts).
import SAMPLE_HTML from "./inline-html-sample.html?raw";
// A page with a video beside it (as Carl's mac-proof page): the chat embeds the clip so it plays in the sandbox.
import MEDIA_HTML from "./inline-html-media.html?raw";
import MEDIA_CLIP from "./inline-html-media.mp4?inline";
import THEME_HTML from "./page-theme.html?raw";
import LIVE_HTML from "./live-chat-demo.html?raw";
// A copy of the vault page .vault-chat/visuals/voice-lab.html (tool:voice-lab.*, mic): its calls reach the real lab service.
import LAB_HTML from "./voice-lab.html?raw";
// A counter that keeps its number with the state service (change 1.2): every view of it shows the same number.
import STATE_HTML from "./page-state.html?raw";
import SANDBOX_HTML from "./page-sandbox.html?raw";
// A page that starts real chats with the converse service (change 1.3): the new chat appears in the chat list.
import CONVERSE_HTML from "./page-converse.html?raw";
// Pages that declare an in-process mount (change 1.5, src/mountHost.ts): one that works, one whose mount() throws.
import PLUGIN_COUNTER_HTML from "./plugin-counter.html?raw";
import PLUGIN_BROKEN_HTML from "./plugin-broken.html?raw";
// A page that reads the catalog (change 1.4): the registered services and the plugins in the vault.
import CATALOG_HTML from "./page-catalog.html?raw";
// An ordinary iframe page (change 1.6): turned off and on with the in-process counter by the supervisor's records.
import PLUGIN_LAB_HTML from "./plugin-lab.html?raw";

const CONV = "c-visual-bfs";
const PATH = ".vault-chat/visuals/bfs-closest-pair.svg";
const MIN = 60_000;

/** Carl asks, the agent's Plugins tool writes the records (server/supervisorTools.ts), on the fake box's log. */
function supervise(ask: string, state: "running" | "stopped", reply: string): Step {
  return {
    run: () => {
      const conv = "c-plugin-supervisor";
      (window as any).__preview.boxPlay({
        log: (box: any) => {
          box.startTurn(conv);
          box.userLine(conv, `u-${state}`, ask);
          for (const [i, plugin] of [".vault-chat/visuals/html-lab.html", ".vault-chat/visuals/plugin-counter.html"].entries()) {
            const id = `plug-${state}-${i}`;
            box.tool(conv, id, "Plugins", { action: state === "stopped" ? "disable" : "enable", plugin: plugin.split("/").pop()!.replace(/\.html$/, "") });
            box.emit(null, { type: "signal", signal: { type: "plugin.desired", plugin, state, at: Date.now(), by: "agent" } });
            box.toolDone(conv, id, `${plugin}: ${state === "stopped" ? "off" : "on"} (by agent)`);
          }
          box.say(conv, reply);
          box.endTurn(conv);
        },
      });
    },
  };
}

/** "disable notes" / "enable notes": the agent's Plugins tool writes the Notes panel's record (app/notes) on the fake box's log. */
function superviseNotes(ask: string, state: "running" | "stopped", reply: string): Step {
  return {
    run: () => {
      const conv = "c-notes-plugin";
      (window as any).__preview.boxPlay({
        log: (box: any) => {
          box.startTurn(conv);
          box.userLine(conv, `u-notes-${state}`, ask);
          const id = `plug-notes-${state}`;
          box.tool(conv, id, "Plugins", { action: state === "stopped" ? "disable" : "enable", plugin: "notes" });
          box.emit(null, { type: "signal", signal: { type: "plugin.desired", plugin: "app/notes", state, at: Date.now(), by: "agent" } });
          box.toolDone(conv, id, `app/notes: ${state === "stopped" ? "off" : "on"} (by agent). Every view of it follows.`);
          box.say(conv, reply);
          box.endTurn(conv);
        },
      });
    },
  };
}

/** The counterexample the agent drew: BFS from s, a and b both at level 4, two edges apart through z. */
export const BFS_SVG = (() => {
  const node = (x: number, y: number, id: string, marked: boolean) =>
    `<circle cx="${x}" cy="${y}" r="20" fill="${marked ? "#0d9488" : "#f4f4f5"}" stroke="${marked ? "#0f766e" : "#71717a"}" stroke-width="2"/>` +
    `<text x="${x}" y="${y + 6}" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="17" font-weight="600" fill="${marked ? "#ffffff" : "#27272a"}">${id}</text>`;
  const edge = (x1: number, y1: number, x2: number, y2: number, hot = false) =>
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${hot ? "#f59e0b" : "#a1a1aa"}" stroke-width="${hot ? 6 : 2.5}" stroke-linecap="round"/>`;
  const level = (y: number, n: number) =>
    `<text x="40" y="${y + 5}" font-family="Inter, system-ui, sans-serif" font-size="14" fill="#71717a">level ${n}</text>` +
    `<line x1="100" y1="${y}" x2="560" y2="${y}" stroke="#e4e4e7" stroke-dasharray="4 6"/>`;
  const ys = [70, 140, 210, 280, 350];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="430" viewBox="0 0 720 430">`,
    `<rect width="720" height="430" rx="14" fill="#ffffff"/>`,
    `<text x="40" y="34" font-family="Inter, system-ui, sans-serif" font-size="18" font-weight="700" fill="#18181b">Why BFS level differences miss the closest pair</text>`,
    ...ys.map((y, i) => level(y, i)),
    edge(330, 70, 330, 140),
    edge(330, 140, 330, 210),
    edge(330, 210, 330, 280),
    edge(330, 280, 260, 350, true),
    edge(330, 280, 400, 350, true),
    node(330, 70, "s", true),
    node(330, 140, "x", false),
    node(330, 210, "y", false),
    node(330, 280, "z", false),
    node(260, 350, "a", true),
    node(400, 350, "b", true),
    `<g font-family="Inter, system-ui, sans-serif" font-size="14" fill="#27272a">`,
    `<rect x="470" y="96" width="232" height="96" rx="10" fill="#f0fdfa" stroke="#99f6e4"/>`,
    `<text x="484" y="122" font-weight="600">Same BFS level</text>`,
    `<text x="484" y="146">d(s,a) = d(s,b) = 4</text>`,
    `<text x="484" y="170">level difference: 0</text>`,
    `<rect x="470" y="222" width="232" height="96" rx="10" fill="#fffbeb" stroke="#fcd34d"/>`,
    `<text x="484" y="248" font-weight="600">Actual closest pair</text>`,
    `<text x="484" y="272">a – z – b: distance 2</text>`,
    `<text x="484" y="296">no two marked vertices adjacent</text>`,
    `</g>`,
    `<circle cx="52" cy="398" r="8" fill="#0d9488"/><text x="66" y="403" font-family="Inter, system-ui, sans-serif" font-size="13" fill="#52525b">marked (R = {s, a, b})</text>`,
    `<line x1="226" y1="398" x2="254" y2="398" stroke="#f59e0b" stroke-width="6" stroke-linecap="round"/><text x="264" y="403" font-family="Inter, system-ui, sans-serif" font-size="13" fill="#52525b">the path the levels can't see</text>`,
    `</svg>`,
  ].join("");
})();

const REPLY = [
  "Here it is — the counterexample, drawn:",
  "",
  `![BFS from s: a and b are both at level 4, but only two edges apart through z](${PATH})`,
  "",
  "Both $a$ and $b$ sit at **level 4**, so subtracting levels gives $0$. The amber path $a - z - b$ is the real distance: **2**. A level records the distance **from $s$**, not between two marked vertices — which is why the multi-source BFS (every marked vertex in the queue at once, each vertex remembering its owner) is the fix.",
].join("\n");

const REAL_PATH = ".vault-chat/visuals/closest-pair-bfs.svg";
const REAL_REPLY =
  "![BFS counterexample with marked vertices s, u, and v](.vault-chat/visuals/closest-pair-bfs.svg)\n\n" +
  "**Blue vertices are marked.** Your BFS puts \\(u\\) and \\(v\\) on the same level, so your rule skips them—but the orange path connects them in just **2 edges**. Either is **3 edges** from \\(s\\).\n\n" +
  "That’s the missed closest pair.";

function conv(now: number, reply = REPLY, id = CONV): W.Conv {
  return {
    id,
    title: "BFS levels and the closest marked pair",
    source: "manual",
    status: "idle",
    unread: false,
    createdAt: now - 12 * MIN,
    lastActivityAt: now - 1 * MIN,
    messages: [
      { role: "user", content: "If I ignore marked vertices on the same level, doesn't the level difference give me the closest pair?" },
      {
        role: "assistant",
        content:
          "**Ignoring same-level vertices still misses valid closest pairs.** Being on the same level doesn't make two vertices close: a level is the distance from $s$, not the distance between them.",
      },
      { role: "user", content: "can you visualize for me?" },
      { role: "assistant", content: reply },
    ],
  };
}

const HTML_CONV = "c-inline-html";
const HTML_PATH = ".vault-chat/visuals/sample-mockup.html";

export const visualScenarios: Scenario[] = [
  {
    id: "inline-html",
    title: "Inline HTML — a live, interactive page in the reply (a composer mockup in the app's own styles)",
    group: "Chat",
    notes:
      "The agent links a vault .html in image syntax: the chat shows it live in a sandboxed frame (no network, no same-origin), sized to its content, with Open in viewer. This page links /app-styles.css, so it renders in the app's real CSS and theme; type in it, press +.",
    build: (ctx: BuildCtx) => {
      ctx.write(HTML_PATH, SAMPLE_HTML);
      ctx.conversations([{
        id: HTML_CONV, title: "Composer mockup", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "show me the composer with the plus menu, as a real mockup" },
          { role: "assistant", content: `Here it is, live — type to enable Send, press + for the menu:\n\n![Composer mockup](${HTML_PATH})\n\nSame classes as the real composer.` },
        ],
      }]);
    },
    activeConversation: HTML_CONV,
    open: [{ chat: true }, { conversation: HTML_CONV }, { sleep: 1200 }],
    surfaces: ["desktop"],
  },
...([false, true] as const).map((big): Scenario => ({
    id: big ? "inline-html-media-big" : "inline-html-media",
    title: big
      ? "Inline HTML with a 9 MB video — too big to embed, the chat hands the frame its bytes as a blob: URL"
      : "Inline HTML with a video — a page's relative <video src> plays in the chat (embedded, no network)",
    group: "Chat",
    notes: "The page links launch.mp4 beside it. The chat embeds a small file as a data: URI; one over 8 MB is handed to the frame on its request and plays from a blob: URL of the frame's own.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/local/pages/mac-proof/index.html", MEDIA_HTML);
      const bin = atob(String(MEDIA_CLIP).split(",")[1] ?? "");
      const clip = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      // Padded after the clip's last box: still the same 3 s video, 9 MB on disk.
      const bytes = big ? new Uint8Array(9 * 1024 * 1024) : clip;
      if (big) bytes.set(clip);
      ctx.writeBytes(".vault-chat/local/pages/mac-proof/launch.mp4", bytes);
      ctx.conversations([{
        id: "c-inline-html-media", title: "Mac proof", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "show me the mac proof" },
          { role: "assistant", content: "Here it is:\n\n![Mac proof](.vault-chat/local/pages/mac-proof/index.html)\n\nThe video is the launch." },
        ],
      }]);
    },
    activeConversation: "c-inline-html-media",
    open: [{ chat: true }, { conversation: "c-inline-html-media" }, { sleep: 1200 }],
    surfaces: ["desktop"],
  })),
  {
    id: "inline-web",
    title: "Web page in a reply — a public page the agent found: a button with its title and site",
    group: "Chat",
    notes:
      "The agent puts ![title](https://…) on its own line: a button with the page's title and site (src/plugins/chat-rows/rows.tsx WebPageLink). A click asks where it opens, as any web link (src/LinkChoice.tsx). Nothing loads in the chat. A badge inside a sentence stays an image.",
    build: (ctx: BuildCtx) => {
      ctx.conversations([{
        id: "c-inline-web", title: "End-user programming", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "find me Geoffrey Litt's post on LLMs and end-user programming" },
          { role: "assistant", content: "Here it is:\n\n![Geoffrey Litt — Malleable software in the age of LLMs](https://www.geoffreylitt.com/2023/03/25/llm-end-user-programming.html)\n\nThe core argument is in the second half." + "\n\nMore notes below so the chat scrolls.".repeat(1) + "\n\n" + Array.from({ length: 12 }, (_, i) => `${i + 1}. A point worth reading closely.`).join("\n") },
        ],
      }]);
    },
    activeConversation: "c-inline-web",
    open: [{ chat: true }, { conversation: "c-inline-web" }, { sleep: 1200 }],
    surfaces: ["desktop"],
  },
  {
    id: "web-pane",
    title: "Web page in a viewer pane — the agent's dev server (an iframe in the app) beside a public page (a native browser view on the laptop)",
    group: "Viewer",
    notes:
      "box:workspace openInPane {url} / Show {url, pane}: a pane holds a web page. Left: a dev server through the box (https on its tailnet name): an iframe in the app's page, so it moves and resizes with the app (the preview can't reach the box, so the frame stays blank); right: a public page (web_embed_open), the native view. Each pane's title row: Back, Forward, Reload, title · host, Browser, Close. In the preview the native view is the dashed stand-in at the exact bounds the pane sends.",
    build: (ctx: BuildCtx) => {
      ctx.write("notes.md", "# Notes\n\nA file, replaced by the dev server.\n");
    },
    open: [
      { file: "notes.md" },
      { run: async () => {
        const { applyLayoutOps } = await import(/* @vite-ignore */ "/src/layoutOps.ts");
        const io = { openInPane: async () => ({ ok: false, error: "files are not opened here" }) };
        await applyLayoutOps([{ op: "openInPane", url: "https://thinkbox.tail1234.ts.net:1560/after/?scenario=compact" }, { op: "openInPane", url: "https://www.geoffreylitt.com/2023/03/25/llm-end-user-programming.html", pane: "right" }], io);
      } },
      { wait: '[data-el="web-pane-body"]' },
      { sleep: 1200 },
    ],
    surfaces: ["desktop"],
  },
  {
    id: "web-drive",
    title: "Driving a web page — the agent reads, clicks and types in a public page; Select puts an element in the composer",
    group: "Viewer",
    notes:
      "box:workspace webPage {do: read | click | type | scroll | select}: the page script (src/webDrive.ts) runs in the native view (web_embed_eval) and the pane's page state carries the text and elements with refs (a password only as filled / empty). The pane's Select button: click an element on the page and it lands as a chip in the composer (Esc stops). In the preview the native view is the dashed stand-in, a local sign-in form.",
    build: (ctx: BuildCtx) => {
      ctx.write("notes.md", "# Notes\n");
      ctx.conversations([{
        id: "c-web-drive", title: "Sign in", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [{ role: "user", content: "sign me in there" }, { role: "assistant", content: "Typed your email and pressed Sign in: the page says you're signed in." }],
      }]);
    },
    activeConversation: "c-web-drive",
    open: [
      { chat: true },
      { conversation: "c-web-drive" },
      { run: async () => {
        const { applyLayoutOps } = await import(/* @vite-ignore */ "/src/layoutOps.ts");
        const io = { openInPane: async () => ({ ok: false, error: "files are not opened here" }) };
        await applyLayoutOps([{ op: "openInPane", url: "https://example.com/signin?form=1" }], io);
      } },
      { wait: '[data-el="web-pane-select"]' },
      { sleep: 1200 },
    ],
    surfaces: ["desktop"],
  },
  {
    id: "apps",
    title: "The vault's apps: the four squares under the file tree, Browser and Mockup",
    group: "Viewer",
    notes: "The two apps as they ship (apps/<Name>/app.json, src/apps.ts), in the vault's .apps. Mockup's server is not running: opening it says so (&dev=<origin>: it is, there).",
    build: (ctx: BuildCtx) => {
      ctx.write("notes.md", "# Notes\n\nA note, open beside the apps.\n");
      ctx.write(".apps/Browser/app.json", BROWSER_APP);
      ctx.write(".apps/Mockup/app.json", MOCKUP_APP);
    },
    host: () => ({ sync: { box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" }, devOrigin: new URLSearchParams(location.search).get("dev") ?? undefined, boxChat: { convs: {} as any, steps: [] } } }),
    open: [{ file: "notes.md" }, { sleep: 400 }],
    surfaces: ["desktop"],
  },
  {
    id: "web-tile-nav",
    title: "Web tile in a three-tile layout — Enter in its address bar loads the page in that same tile; the other tiles stay",
    group: "Viewer",
    notes:
      "Carl 12-09: a file at the left, a web page top-right, a chat bottom-right. Typing in the web tile's address bar goes there in that tile (src/webPane.ts openTyped -> navigateWebPane, as openInPane {tile, url}); it used to go through openInPane {url, pane}, which could rebuild the layout.",
    build: (ctx: BuildCtx) => {
      ctx.write("notes.md", "# Notes\n\nThe left tile: it stays.\n");
      ctx.conversations([{
        id: "c-web-tile", title: "Voice mockups", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [{ role: "user", content: "open the localhost in the upper tile" }, { role: "assistant", content: "It is in the top-right tile." }],
      }]);
    },
    activeConversation: "c-web-tile",
    open: [
      { file: "notes.md" },
      { run: async () => {
        const { applyLayoutOps } = await import(/* @vite-ignore */ "/src/layoutOps.ts");
        const io = { openInPane: async () => ({ ok: false, error: "files are not opened here" }) };
        await applyLayoutOps([{ op: "openInPane", url: "https://thinkbox.tail1234.ts.net:1560/after/?scenario=compact", pane: "right" }, { op: "webBar", pane: "right", hidden: false }, { op: "openInPane", chat: "c-web-tile", spot: "bottom-right" }], io);
      } },
      { wait: '[data-el="web-pane-address"]' },
      { sleep: 800 },
    ],
    surfaces: ["desktop"],
  },
  {
    id: "web-tile-nav-chat",
    title: "Web tile above a chat tile — Enter in its address bar keeps both tiles (it used to fill the viewer and close the chat)",
    group: "Viewer",
    notes: "Carl 12-09: the web page is the only file tile, a chat below it. The address bar navigates that tile (navigateWebPane); before, it opened the page as a new thing, which filled the viewer.",
    build: (ctx: BuildCtx) => {
      ctx.conversations([{
        id: "c-web-tile2", title: "Voice mockups", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [{ role: "user", content: "open the localhost in the upper tile" }, { role: "assistant", content: "It is in the top tile." }],
      }]);
    },
    activeConversation: "c-web-tile2",
    open: [
      { run: async () => {
        const { applyLayoutOps } = await import(/* @vite-ignore */ "/src/layoutOps.ts");
        const io = { openInPane: async () => ({ ok: false, error: "files are not opened here" }) };
        await applyLayoutOps([{ op: "openInPane", url: "https://thinkbox.tail1234.ts.net:1560/after/?scenario=compact" }, { op: "webBar", hidden: false }, { op: "openInPane", chat: "c-web-tile2", spot: "bottom" }], io);
      } },
      { wait: '[data-el="web-pane-address"]' },
      { sleep: 800 },
    ],
    surfaces: ["desktop"],
  },
  {
    id: "link-choice",
    title: "A web link in a chat — Open in browser, or drag Open in vault-chat into a tile",
    group: "Chat",
    notes: "Clicking a web link asks where it goes, at the click (src/LinkChoice.tsx), a wrapped link too: Open in browser (box:workspace webPage {do: browser, url}), or Open in vault-chat, dragged onto a spot like + New chat; the drop is box:workspace openInPane {url, spot}. Esc or a click away closes it.",
    build: (ctx: BuildCtx) => {
      ctx.write("notes.md", "# Notes\n\nA file in a tile.\n");
      ctx.conversations([{
        id: "c-link-choice", title: "Reading", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [{ role: "user", content: "where's that post?" }, { role: "assistant", content: "Here: [Malleable software](https://www.geoffreylitt.com/2023/03/25/llm-end-user-programming.html).\n\nThe follow-up is the essay from Ink & Switch, [Malleable software: restoring user agency in a world of locked-down apps](https://www.inkandswitch.com/essay/malleable-software/), which goes further." }],
      }]);
    },
    activeConversation: "c-link-choice",
    open: [{ file: "notes.md" }, { chat: true }, { conversation: "c-link-choice" }, { sleep: 800 }],
    surfaces: ["desktop"],
  },
  {
    id: "web-pane-link",
    title: "Web page in a viewer pane — an address no view may show (a LAN host): the pane says why and links to it",
    group: "Viewer",
    notes: "A pane whose address is neither public nor the box's dev origin gets no native view: the reason and a link that opens the browser (box:workspace webPage {do: browser}).",
    build: (ctx: BuildCtx) => {
      ctx.write("notes.md", "# Notes\n");
    },
    open: [
      { run: async () => {
        const { openWebInPane } = await import(/* @vite-ignore */ "/src/webPane.ts");
        openWebInPane("http://192.168.1.20:8080/admin");
      } },
      { wait: '[data-el="web-pane-link"]' },
    ],
    surfaces: ["desktop"],
  },
  {
    id: "page-theme",
    title: "Page theme — a vault .html follows the app's theme live (--vc-* variables); the newest embed of a file is the live one",
    group: "Chat",
    notes: "theme-demo.html uses --vc-bg/--vc-fg/--vc-muted/--vc-border/--vc-accent. It is embedded twice: the older embed folds to a static row. Switch the theme in Settings and the page follows without a reload.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/theme-demo.html", THEME_HTML);
      ctx.conversations([{
        id: "c-page-theme", title: "Page theme", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "show me the theme demo" },
          { role: "assistant", content: "First try:\n\n![Theme demo](.vault-chat/visuals/theme-demo.html)" },
          { role: "user", content: "again" },
          { role: "assistant", content: "Again:\n\n![Theme demo](.vault-chat/visuals/theme-demo.html)" },
        ],
      }]);
    },
    activeConversation: "c-page-theme",
    open: [{ chat: true }, { conversation: "c-page-theme" }, { sleep: 1200 }],
    surfaces: ["desktop"],
  },
  {
    id: "page-live-edit",
    title: "Page live edit — the inline copy of a page reloads when its file changes",
    group: "Chat",
    notes: "At 4 s the file is rewritten on disk (Version 2): the inline copy reloads by itself. theme-demo.html uses --vc-bg/--vc-fg/--vc-muted/--vc-border/--vc-accent. It is embedded twice: the older embed folds to a static row. Switch the theme in Settings and the page follows without a reload.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/theme-demo.html", THEME_HTML);
      ctx.conversations([{
        id: "c-page-edit", title: "Page theme", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "show me the theme demo" },
          { role: "assistant", content: "First try:\n\n![Theme demo](.vault-chat/visuals/theme-demo.html)" },
        ],
      }]);
    },
    activeConversation: "c-page-edit",
    open: [{ chat: true }, { conversation: "c-page-edit" }, { sleep: 4000 }, { run: async (api) => { const { invoke } = await import("@tauri-apps/api/core"); const { refreshOpenFiles } = await import("../../src/liveReload"); const rel = ".vault-chat/visuals/theme-demo.html"; const cur = await invoke<string>("read_text_file", { path: `${api.vault}/${rel}` }); await invoke("write_text_file", { path: `${api.vault}/${rel}`, contents: cur.replace("Version 1", "Version 2 (edited)").replace("<p class=\"muted\">", "<p>Edited on disk: the chat copy reloaded.</p><p class=\"muted\">") }); await refreshOpenFiles({ paths: [rel] }); } }, { sleep: 3000 }],
    surfaces: ["desktop"],
  },
  {
    id: "page-theme-viewer",
    title: "Page theme in the viewer — a vault .html follows the app's theme live (--vc-* variables); the newest embed of a file is the live one",
    group: "Chat",
    notes: "theme-demo.html uses --vc-bg/--vc-fg/--vc-muted/--vc-border/--vc-accent. It is embedded twice: the older embed folds to a static row. Switch the theme in Settings and the page follows without a reload.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/theme-demo.html", THEME_HTML);
      ctx.conversations([{
        id: "c-page-theme", title: "Page theme", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "show me the theme demo" },
          { role: "assistant", content: "First try:\n\n![Theme demo](.vault-chat/visuals/theme-demo.html)" },
          { role: "user", content: "again" },
          { role: "assistant", content: "Again:\n\n![Theme demo](.vault-chat/visuals/theme-demo.html)" },
        ],
      }]);
    },
    activeConversation: "c-page-theme",
    open: [{ chat: true }, { file: ".vault-chat/visuals/theme-demo.html" }, { sleep: 1500 }],
    surfaces: ["desktop"],
  },
  {
    id: "live-page",
    title: "Live page — a vault .html that declares `ask` gets a one-time grant, then streams AI replies (vc.ask)",
    group: "Chat",
    notes:
      "The page's <meta name=\"vc-capabilities\" content=\"ask\"> makes it a live page: the app asks once (Allow), the box mints a scoped token, and the page's nested chat streams scripted replies through vc.ask (an ephemeral read-only side session, no chat created).",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/live-chat-demo.html", LIVE_HTML);
      ctx.conversations([{
        id: "c-live-page", title: "Live chat demo", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "make me a tiny chat app that talks to the AI" },
          { role: "assistant", content: "Here it is, live:\n\n![Live chat](.vault-chat/visuals/live-chat-demo.html)" },
        ],
      }]);
    },
    host: (now: number) => ({
      sync: {
        box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" },
        boxChat: {
          convs: {
            "c-live-page": {
              title: "Live chat demo", source: "manual", status: "idle",
              meta: { unread: false, createdAt: now - 5 * MIN, lastActivityAt: now - MIN },
              messages: [
                { role: "user", content: "make me a tiny chat app that talks to the AI" },
                { role: "assistant", content: "Here it is, live:\n\n![Live chat](.vault-chat/visuals/live-chat-demo.html)" },
              ],
            },
          } as any,
          steps: [],
        },
      },
    }),
    llm: { scripts: [{ id: "live-ask", match: /./, steps: [{ text: "Hi! I'm answering through vc.ask: an ephemeral, read-only side session on the box, streamed into this page. Nothing here touched your vault or your chat list." }] }] },
    activeConversation: "c-live-page",
    open: [{ chat: true }, { conversation: "c-live-page" }, { sleep: 1200 }],
    surfaces: ["desktop"],
  },
  {
    id: "live-page-viewer",
    title: "Live page in the viewer — a vault .html that declares `ask` gets a one-time grant, then streams AI replies (vc.ask)",
    group: "Chat",
    notes:
      "The page's <meta name=\"vc-capabilities\" content=\"ask\"> makes it a live page: the app asks once (Allow), the box mints a scoped token, and the page's nested chat streams scripted replies through vc.ask (an ephemeral read-only side session, no chat created).",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/live-chat-demo.html", LIVE_HTML);
      ctx.conversations([{
        id: "c-live-page", title: "Live chat demo", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "make me a tiny chat app that talks to the AI" },
          { role: "assistant", content: "Here it is, live:\n\n![Live chat](.vault-chat/visuals/live-chat-demo.html)" },
        ],
      }]);
    },
    host: (now: number) => ({
      sync: {
        box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" },
        boxChat: {
          convs: {
            "c-live-page": {
              title: "Live chat demo", source: "manual", status: "idle",
              meta: { unread: false, createdAt: now - 5 * MIN, lastActivityAt: now - MIN },
              messages: [
                { role: "user", content: "make me a tiny chat app that talks to the AI" },
                { role: "assistant", content: "Here it is, live:\n\n![Live chat](.vault-chat/visuals/live-chat-demo.html)" },
              ],
            },
          } as any,
          steps: [],
        },
      },
    }),
    llm: { scripts: [{ id: "live-ask", match: /./, steps: [{ text: "Hi! I'm answering through vc.ask: an ephemeral, read-only side session on the box, streamed into this page. Nothing here touched your vault or your chat list." }] }] },
    activeConversation: "c-live-page",
    open: [{ file: ".vault-chat/visuals/live-chat-demo.html" }, { sleep: 1500 }],
    surfaces: ["desktop"],
  },
  {
    id: "page-sandbox",
    title: "Page in the viewer's sandbox — a deck that calls history.replaceState, localStorage and document.cookie at load still draws, and reports how it ran (_page)",
    group: "Chat",
    notes:
      "2026-12-12: a deck's go() called history.replaceState(null, '', '#3'). In the viewer's frame (sandboxed, no address of its own) that threw at load, nothing after it ran, and the page was blank on the laptop but fine in a headless check of the file. The frame's shims (src/pageCompat.ts) make those calls harmless; the page script reports what the page threw and drew as its _page state (src/pageReport.ts). The scenario fails unless the page's own report says: no errors, its text drawn, nothing left empty.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/deck.html", SANDBOX_HTML);
    },
    // The page's report goes to the box (the page is live once the box grants it): a box, no chats.
    host: () => ({ sync: { box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" } } }),
    open: [
      {
        // The page saves its report through the app (vc.state.set → a message from its frame): kept as it passes.
        run: () => {
          const w = window as unknown as { __pageReports?: Record<string, unknown>[] };
          w.__pageReports = [];
          window.addEventListener("message", (e) => {
            const d = e.data as { op?: string; path?: string; method?: string; body?: ArrayBuffer } | null;
            if (!d || d.op !== "fetch" || d.method !== "POST" || d.path !== "/api/v2/plugin/state" || !d.body) return;
            try {
              const j = JSON.parse(new TextDecoder().decode(d.body)) as { key?: string; value?: Record<string, unknown> };
              if (j.key === "_page" && j.value) w.__pageReports!.push(j.value);
            } catch {
              /* not a state write */
            }
          });
        },
      },
      { file: ".vault-chat/visuals/deck.html" },
      {
        run: async () => {
          const w = window as unknown as { __pageReports: { errorCount?: number; errors?: unknown[]; text?: number; empty?: string[] }[] };
          const until = Date.now() + 10_000;
          while (!w.__pageReports.length && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
          const r = w.__pageReports[w.__pageReports.length - 1];
          if (!r) throw new Error("the page in the viewer never reported how it ran (_page)");
          if (r.errorCount || (r.text ?? 0) < 40 || r.empty?.length) throw new Error(`the page did not run cleanly in the viewer's frame: ${JSON.stringify(r)}`);
        },
      },
    ],
    surfaces: ["desktop"],
  },
  {
    id: "page-state",
    title: "Page state — a counter page keeps its number in the box's log (vc.state): the chat's copy and the viewer show one counter",
    group: "Chat",
    notes:
      "The page declares state, log (every page has them: no Allow prompt). +1 in the chat's inline copy sets the count through vc.state.set; Open in viewer mounts a second view that reads the same state; +1 there, close the viewer, and the chat's copy shows the new number (vc.state.subscribe).",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/counter.html", STATE_HTML);
      ctx.conversations([{
        id: "c-page-state", title: "Counter page", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "make me a click counter that is the same everywhere I open it" },
          { role: "assistant", content: "Here it is; its number lives on the box:\n\n![Counter](.vault-chat/visuals/counter.html)" },
        ],
      }]);
    },
    host: (now: number) => ({
      sync: {
        box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" },
        boxChat: {
          convs: {
            "c-page-state": {
              title: "Counter page", source: "manual", status: "idle",
              meta: { unread: false, createdAt: now - 5 * MIN, lastActivityAt: now - MIN },
              messages: [
                { role: "user", content: "make me a click counter that is the same everywhere I open it" },
                { role: "assistant", content: "Here it is; its number lives on the box:\n\n![Counter](.vault-chat/visuals/counter.html)" },
              ],
            },
          } as any,
          steps: [],
        },
      },
    }),
    activeConversation: "c-page-state",
    open: [{ chat: true }, { conversation: "c-page-state" }, { sleep: 1200 }],
    surfaces: ["desktop"],
  },
  {
    id: "page-catalog",
    title: "Page catalog — a page lists the registered services and the vault's plugins (vc.catalog)",
    group: "Chat",
    notes:
      "The page declares catalog. After the one-time Allow, Read the catalog fetches GET /api/v2/plugin/catalog: every registered service (who supplies it, its line) and every page in the vault with a vc-capabilities or vc-mount manifest (its name, where it runs, what it needs). The plain picture page is not a plugin and is not listed.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/plugin-catalog.html", CATALOG_HTML);
      ctx.write(".vault-chat/visuals/counter.html", STATE_HTML);
      ctx.write(".vault-chat/visuals/start-chat.html", CONVERSE_HTML);
      ctx.write(".vault-chat/visuals/voice-lab.html", LAB_HTML);
      ctx.write(".vault-chat/visuals/live-chat-demo.html", LIVE_HTML);
      ctx.write(".vault-chat/visuals/plugin-counter.html", PLUGIN_COUNTER_HTML);
      ctx.write(".vault-chat/visuals/inline-html-sample.html", SAMPLE_HTML);
    },
    host: () => ({ sync: { box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" }, boxChat: { convs: {} as any, steps: [] } } }),
    open: [{ file: ".vault-chat/visuals/plugin-catalog.html" }, { sleep: 1500 }],
    surfaces: ["desktop"],
  },
  {
    id: "page-converse",
    title: "Page converse — a page starts a real chat (vc.converse.start): it appears in the chat list",
    group: "Chat",
    notes:
      "The page declares converse. After the one-time Allow, Start a chat sends its text as a start: the box makes a new chat (marked as the page's), the chat list shows it, and the page lists it from vc.converse.list().",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/start-chat.html", CONVERSE_HTML);
      ctx.conversations([{
        id: "c-page-converse", title: "Chat starter page", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "make me a page that can start a chat for me" },
          { role: "assistant", content: "Here it is; what you type there becomes a new chat:\n\n![Start a chat](.vault-chat/visuals/start-chat.html)" },
        ],
      }]);
    },
    host: (now: number) => ({
      sync: {
        box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" },
        boxChat: {
          convs: {
            "c-page-converse": {
              title: "Chat starter page", source: "manual", status: "idle",
              meta: { unread: false, createdAt: now - 5 * MIN, lastActivityAt: now - MIN },
              messages: [
                { role: "user", content: "make me a page that can start a chat for me" },
                { role: "assistant", content: "Here it is; what you type there becomes a new chat:\n\n![Start a chat](.vault-chat/visuals/start-chat.html)" },
              ],
            },
          } as any,
          steps: [],
        },
      },
    }),
    activeConversation: "c-page-converse",
    open: [{ chat: true }, { conversation: "c-page-converse" }, { sleep: 1200 }],
    surfaces: ["desktop"],
  },
  {
    id: "plugin-supervisor",
    title: "Supervisor — 'disable html-lab and the counter': both are taken down in the viewer and the chat (iframe and in-process alike); 'enable' brings them back",
    group: "Chat",
    notes:
      "The viewer shows html-lab.html (an iframe page); the chat shows the in-process counter inline (and html-lab collapsed to its viewer link). Carl asks to disable both: the agent's Plugins tool writes two plugin.desired records (stopped) to the box's log; every view follows (src/pluginSupervisorApp.ts) and shows 'is turned off' in its place. Then enable: two more records, and both run again, fresh.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/html-lab.html", PLUGIN_LAB_HTML);
      ctx.write(".vault-chat/visuals/plugin-counter.html", PLUGIN_COUNTER_HTML);
      ctx.conversations([{
        id: "c-plugin-supervisor", title: "Plugins on and off", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "show me the lab page and the counter" },
          { role: "assistant", content: "The lab page:\n\n![HTML lab](.vault-chat/visuals/html-lab.html)\n\nAnd the counter, mounted in the app itself:\n\n![Counter](.vault-chat/visuals/plugin-counter.html)" },
        ],
      }]);
    },
    host: (now: number) => ({
      sync: {
        box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" },
        boxChat: {
          convs: {
            "c-plugin-supervisor": {
              title: "Plugins on and off", source: "manual", status: "idle",
              meta: { unread: false, createdAt: now - 5 * MIN, lastActivityAt: now - MIN },
              messages: [
                { role: "user", content: "show me the lab page and the counter" },
                { role: "assistant", content: "The lab page:\n\n![HTML lab](.vault-chat/visuals/html-lab.html)\n\nAnd the counter, mounted in the app itself:\n\n![Counter](.vault-chat/visuals/plugin-counter.html)" },
              ],
            },
          } as any,
          steps: [{ status: { "c-plugin-supervisor": "idle" } }],
        },
      },
    }),
    activeConversation: "c-plugin-supervisor",
    open: [
      { chat: true },
      { conversation: "c-plugin-supervisor" },
      { file: ".vault-chat/visuals/html-lab.html" },
      { sleep: 6000 },
      supervise("disable html-lab and the counter", "stopped", "Turned off both: html-lab.html and plugin-counter.html are off in every view (the viewer, this chat, the phone, their links)."),
      { sleep: 6000 },
      supervise("enable them again", "running", "Both are on again."),
      { sleep: 4000 },
    ],
    surfaces: ["desktop"],
  },
  {
    id: "notes-plugin",
    title: "Notes plugin — the Notes panel runs through the plugin host; 'disable notes' takes it (and its titlebar button) away, 'enable notes' brings it back as it was",
    group: "Chat",
    notes:
      "Stage 2, first item. The Notes panel (src/plugins/notes) is mounted through the in-process plugin host and follows the supervisor's records for app/notes. Open it from the titlebar: the same panel, notes and filters. Carl asks to disable notes: the agent's Plugins tool writes plugin.desired stopped for app/notes; the panel and its button go. Enable: they come back, and the panel opens as before.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/notes.jsonl", ((): string[] => {
        const iso = (t: number) => new Date(t).toISOString();
        const n = (id: string, ago: number, status: string, draft: string, anchor?: { path: string; at?: string; sel?: string }) =>
          JSON.stringify({ id, timestamp: iso(ctx.now - ago), last_updated: iso(ctx.now - ago), anchors: anchor ? [{ source_path: anchor.path, source_kind: "markdown", source_anchor: anchor.at ?? null, source_selection: anchor.sel ?? null, primary: true }] : [], turns: [], user_draft: draft, status });
        return [
          n("note-eigengap", 26 * 60 * MIN, "open", "When does the eigengap heuristic fail? Office hours said: very different cluster sizes. Find a reference.", { path: "notes/spectral-clustering.md", sel: "When does the eigengap heuristic for choosing $k$ fail?" }),
          n("note-hw4", 5 * 60 * MIN, "open", "Problem 2: check the sign of the boundary term before integrating by parts.", { path: "Physics/hw4.md", at: "Problem 2" }),
          n("note-readgroup", 3 * 60 * MIN, "open", "Reply about Thursday's reading group — suggest the Chinchilla follow-ups."),
          n("note-table", 40 * 60 * MIN, "resolved", "Writeup table should show tokens per seed."),
        ];
      })().join("\n") + "\n");
      ctx.conversations([{
        id: "c-notes-plugin", title: "Notes on and off", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [{ role: "user", content: "what's in my notes?" }, { role: "assistant", content: "Three open notes: the eigengap question, the sign in hw4 problem 2, and the reading group reply." }],
      }]);
    },
    host: (now: number) => ({
      sync: {
        box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" },
        boxChat: {
          convs: {
            "c-notes-plugin": {
              title: "Notes on and off", source: "manual", status: "idle",
              meta: { unread: false, createdAt: now - 5 * MIN, lastActivityAt: now - MIN },
              messages: [{ role: "user", content: "what's in my notes?" }, { role: "assistant", content: "Three open notes: the eigengap question, the sign in hw4 problem 2, and the reading group reply." }],
            },
          } as any,
          steps: [{ status: { "c-notes-plugin": "idle" } }],
        },
      },
    }),
    activeConversation: "c-notes-plugin",
    open: [
      { chat: true },
      { conversation: "c-notes-plugin" },
      { sleep: 2500 },
      { click: "button[title='Notes (Ctrl+N to create)']" },
      { sleep: 2000 },
      { click: "[data-note-id='note-hw4'] > div" },
      { sleep: 2500 },
      superviseNotes("disable notes", "stopped", "Turned off the Notes panel (app/notes): it is gone from the app until you enable it. Your notes stay in notes.jsonl."),
      { sleep: 4500 },
      superviseNotes("enable notes", "running", "The Notes panel is on again."),
      { sleep: 3000 },
      { key: "Escape" },
      { sleep: 1200 },
      { click: "button[title='Notes (Ctrl+N to create)']" },
      { sleep: 2500 },
    ],
    surfaces: ["desktop"],
  },
  {
    id: "plugin-mount",
    title: "In-process mount — a page that declares vc-mount: in-process runs in the app itself (no iframe); one that throws becomes an error card and the app stands",
    group: "Chat",
    notes:
      "Two pages with <meta name=\"vc-mount\" content=\"in-process\">, inline in a reply. The counter's mount(el, api) runs in the app's own document (a shadow root, no iframe): +1 counts. The broken one's mount() throws: its box shows 'Broken widget stopped' with the error and a Reload, and the chat, the composer and the counter keep working.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/plugin-counter.html", PLUGIN_COUNTER_HTML);
      ctx.write(".vault-chat/visuals/plugin-broken.html", PLUGIN_BROKEN_HTML);
      ctx.conversations([{
        id: "c-plugin-mount", title: "In-process plugins", source: "manual", status: "idle", unread: false,
        createdAt: ctx.now - 5 * MIN, lastActivityAt: ctx.now - MIN,
        messages: [
          { role: "user", content: "mount a plugin without an iframe, and show me what happens when one is broken" },
          { role: "assistant", content: "A counter, mounted in the app itself:\n\n![Counter](.vault-chat/visuals/plugin-counter.html)\n\nAnd one whose mount() throws:\n\n![Broken widget](.vault-chat/visuals/plugin-broken.html)" },
        ],
      }]);
    },
    host: (now: number) => ({
      sync: {
        box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" },
        boxChat: {
          convs: {
            "c-plugin-mount": {
              title: "In-process plugins", source: "manual", status: "idle",
              meta: { unread: false, createdAt: now - 5 * MIN, lastActivityAt: now - MIN },
              messages: [
                { role: "user", content: "mount a plugin without an iframe, and show me what happens when one is broken" },
                { role: "assistant", content: "A counter, mounted in the app itself:\n\n![Counter](.vault-chat/visuals/plugin-counter.html)\n\nAnd one whose mount() throws:\n\n![Broken widget](.vault-chat/visuals/plugin-broken.html)" },
              ],
            },
          } as any,
          steps: [],
        },
      },
    }),
    activeConversation: "c-plugin-mount",
    open: [{ chat: true }, { conversation: "c-plugin-mount" }, { sleep: 1200 }],
    surfaces: ["desktop"],
  },
  {
    id: "live-page-voice-lab",
    title: "Voice lab — a live page with tool:voice-lab.* compares TTS/STT engines on the box (vc.tool, vc.mic)",
    group: "Chat",
    notes:
      "voice-lab.html declares mic + tool:voice-lab.*; after the one-time Allow its calls go to the box's /api/v2/lab/* route (here: the real lab proxy and the real local service). Needs the service on 127.0.0.1:8871.",
    build: (ctx: BuildCtx) => {
      ctx.write(".vault-chat/visuals/voice-lab.html", LAB_HTML);
    },
    host: () => ({ sync: { box: { box: "https://thinkbox.tail0a1b2.ts.net", vault: "summer-demo" } } }),
    open: [{ file: ".vault-chat/visuals/voice-lab.html" }, { sleep: 1500 }],
    surfaces: ["desktop"],
  },
  {
    id: "visual-inline",
    title: "Visuals — \"can you visualize for me?\" answered inline, on the laptop",
    group: "Chat",
    notes:
      "Carl on the laptop asks for a visual: the agent writes a real diagram (an SVG in .vault-chat/visuals/) and puts it in its reply, where he is talking. The chat's own image renderer shows it inline; nothing goes to the iPad unless he asks for the board.",
    build: (ctx: BuildCtx) => {
      ctx.write(PATH, BFS_SVG);
      ctx.conversations([conv(ctx.now)]);
    },
    activeConversation: CONV,
    open: [{ chat: true }, { conversation: CONV }, { sleep: 800 }],
    surfaces: ["desktop"],
  },
  {
    id: "visual-inline-real",
    title: "Visuals — the real model's answer to \"can you visualize for me?\" (box test instance)",
    group: "Chat",
    notes:
      "The SVG and the reply GPT-6.1 Sol wrote on the box's throwaway instance when asked from the laptop after a BFS discussion: a write, a read-back, and the picture inline in the reply. No BoardSend, no BoardMake.",
    build: (ctx: BuildCtx) => {
      ctx.write(REAL_PATH, REAL_SVG);
      ctx.conversations([conv(ctx.now, REAL_REPLY, `${CONV}-real`)]);
    },
    activeConversation: `${CONV}-real`,
    open: [{ chat: true }, { conversation: `${CONV}-real` }, { sleep: 800 }],
    surfaces: ["desktop"],
  },
];
