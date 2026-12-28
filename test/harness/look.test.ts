// The look (Classic or Soft, src/settingsRecords.ts) at the first frame: index.html's own lookup, run as it is, says
// what src/firstTheme.ts says, so no window starts in the wrong look. Soft is data-look="soft" on <html>; Classic no attribute.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const G = globalThis as any;
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const store = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};
const HEAD = /<script>([\s\S]*?)<\/script>/.exec(read("index.html"))![1]!;

/** The attributes index.html puts on <html> before anything is painted. */
function firstFrame(session: ReturnType<typeof store>, local: ReturnType<typeof store>): Record<string, string> {
  const dataset: Record<string, string> = {};
  new Function("document", "sessionStorage", "localStorage", HEAD)({ documentElement: { dataset } }, session, local);
  return dataset;
}

test("the first frame has the look the window last showed: its own copy, else the laptop's, else Classic (no attribute)", async () => {
  const T = await import("../../src/firstTheme.ts");
  const was = [G.sessionStorage, G.localStorage];
  const put = (k: string, v: unknown) => Object.defineProperty(G, k, { value: v, configurable: true, writable: true });
  try {
    for (const [session, local, want] of [[null, null, "classic"], [null, "soft", "soft"], ["soft", "classic", "soft"], ["classic", "soft", "classic"], ["nonsense", "soft", "soft"], [null, "nonsense", "classic"]] as const) {
      const s = store(), l = store();
      if (session) s.setItem(T.LOOK_SESSION, session);
      if (local) l.setItem(T.LOOK_LOCAL, local);
      put("sessionStorage", s);
      put("localStorage", l);
      assert.equal(T.firstPaintLook(), want);
      const d = firstFrame(s, l);
      assert.equal(d.look, want === "soft" ? "soft" : undefined, `index.html: ${session} / ${local}`);
      assert.equal(d.theme, "graphite", "the theme is its own choice");
    }
    // A pick is kept for the next start and the next window.
    const s = store(), l = store();
    put("sessionStorage", s);
    put("localStorage", l);
    T.keepLook("soft");
    T.keepTheme("light");
    assert.deepEqual({ ...firstFrame(s, l) }, { theme: "light", look: "soft" });
    assert.deepEqual({ ...firstFrame(store(), l) }, { theme: "light", look: "soft" }, "a new window");
    // A core swap's record says both, over the copies; an older core's says no look.
    s.setItem("vc.coreSwap", JSON.stringify({ theme: "graphite", look: "classic" }));
    assert.deepEqual({ ...firstFrame(s, l) }, { theme: "graphite" });
    s.setItem("vc.coreSwap", JSON.stringify({ theme: "graphite" }));
    assert.deepEqual({ ...firstFrame(s, l) }, { theme: "graphite", look: "soft" });
  } finally {
    put("sessionStorage", was[0]);
    put("localStorage", was[1]);
  }
});

test("showLook: Soft is the attribute, Classic is none", async () => {
  const { showLook } = await import("../../src/firstTheme.ts");
  const root = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
  showLook("soft", root);
  assert.equal(root.dataset.look, "soft");
  showLook("classic", root);
  assert.equal("look" in root.dataset, false);
});

test("Classic is untouched: every rule of soft.css asks for the look", () => {
  const css = read("src/soft.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const selectors = [...css.matchAll(/(^|\})\s*([^{}@]+)\{/g)].map((m) => m[2]!.trim());
  assert.ok(selectors.length > 40);
  for (const s of selectors) assert.match(s, /^(html)?\[data-look="soft"\]/, s);
  for (const s of selectors) assert.ok(!/,\s*(?!\s*(html)?\[data-look)/.test(s.replace(/\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, "")), `each part of: ${s}`);
});

test("Soft's lifted box is for a menu, never for the button that opens one", async () => {
  const { parseHTML } = await import("linkedom");
  const css = read("src/soft.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const lifted = css.split("}").map((r) => r.split("{")).filter((r) => r[1]?.includes("box-shadow: var(--s-lift)")).map((r) => r[0]!.trim());
  const { document } = parseHTML('<html data-look="soft"><body><div data-el="vault-picker-menu"><button data-el="picker-row-menu"></button></div></body></html>');
  const hit = (el: string) => lifted.some((s) => document.querySelector(`[data-el="${el}"]`)!.matches(s));
  assert.equal(hit("vault-picker-menu"), true);
  assert.equal(hit("picker-row-menu"), false);
});
