// Self-test: boot every scenario (desktop; phone for phone scenarios) on each
// running side and assert zero console errors, zero page errors, zero
// unknown ("not faked") commands, zero refused/outbound requests and that the
// scenario's open-steps completed. Scenarios play their `open` steps at full
// speed (narrate=0); --narrated plays the narrated ones instead (captions, at
// 2×) and asserts the narration reached its last caption.
//   node preview/test.mjs [--side before|after|both] [--only id,id] [--part 2/5] [--shots dir] [--narrated]
// Needs `npm run preview` running (or set PREVIEW_BEFORE / PREVIEW_AFTER).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launch } from "./tools/browser.mjs";
import { inPart, parsePart, runKey } from "./tools/parts.mjs";

const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const sides = { before: process.env.PREVIEW_BEFORE ?? "http://127.0.0.1:1520/before", after: process.env.PREVIEW_AFTER ?? "http://127.0.0.1:1521/after" };
const which = opt("side", "before");
const only = opt("only", "")?.split(",").filter(Boolean);
const shots = opt("shots", null);
if (shots) mkdirSync(shots, { recursive: true });
const base = opt("base", "synthetic");
const narrated = argv.includes("--narrated");
// --json <file>: every result as JSON too (windows-check.yml compares Windows with Linux by it).
const jsonOut = opt("json", null);
// How long a desktop scenario's steps may take (CI shortens it: a scenario that hangs costs this much).
const STEPS_MS = Number(process.env.PREVIEW_STEPS_MS ?? 60000);

// Console noise that is the app's own expected logging, not a failure.
const ALLOWED_ERRORS = [/Download the React DevTools/];

async function alive(url) {
  try {
    return (await fetch(url + "/__preview/info", { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
}

// --part 2/5: every 5th run of the list from the 2nd on; the parts together are the whole list (tools/parts.mjs).
const part = parsePart(opt("part", "1/1"));
/** Every run this part chose from, whichever part it fell in: the verdict checks that each ran somewhere. */
const listed = [];
const results = [];
const targets = which === "both" ? ["before", "after"] : [which];
for (const side of targets) {
  const origin = sides[side];
  if (!(await alive(origin))) {
    results.push({ side, id: "(server)", ok: false, problems: [`${origin} not running`] });
    continue;
  }
  const list = await (await fetch(origin + "/__preview/scenarios.json")).json();
  for (const sc of list) {
    if (only?.length && !only.includes(sc.id)) continue;
    // --narrated: only the surfaces that have narration.
    const surfaces = narrated ? sc.surfaces.filter((s) => sc.narrate?.[s]) : sc.surfaces;
    for (const surface of surfaces) {
      listed.push(runKey({ surface, id: sc.id }));
      if (!inPart(listed.length - 1, part)) continue;
      const t0 = Date.now();
      const phone = surface === "phone";
      const { browser, page, log } = await launch(phone ? { width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 } : { width: 1400, height: 900 });
      const url = (phone ? `${origin}/phone?scenario=${sc.id}&base=${base}` : `${origin}/?scenario=${sc.id}&side=${side}&base=${base}`) + (narrated ? "&narrate=1&speed=2" : "&narrate=0");
      const problems = [];
      let st = null;
      try {
        await page.goto(url, { timeout: 30000 });
        if (phone) {
          await page.waitForFunction(() => window.__previewPhone?.ready && !document.querySelector(".gate"), null, { timeout: 25000 }).catch(() => problems.push("phone did not render / steps did not finish"));
          await page.waitForTimeout(1500);
          if (narrated) await page.waitForFunction(() => window.__previewPhone?.narrated, null, { timeout: 300000 }).catch(() => problems.push("narration did not finish in 5 min"));
          const pst = await page.evaluate(() => ({ refused: window.__previewPhone?.refused ?? [], stepError: window.__previewPhone?.stepError ?? null }));
          for (const r of pst.refused) problems.push(`refused: ${r}`);
          if (pst.stepError) problems.push(`phone step: ${pst.stepError}`);
        } else {
          await page.waitForFunction(() => window.__preview?.stepsDone, null, { timeout: narrated ? 300000 : STEPS_MS }).catch(() => problems.push(`steps did not finish in ${narrated ? "5 min" : `${STEPS_MS / 1000} s`}`));
          await page.waitForTimeout(1500);
        }
        if (narrated) {
          const card = await page.evaluate(() => {
            const r = document.querySelector("#vc-narrate")?.shadowRoot;
            return r ? { n: r.querySelector(".n")?.textContent, t: r.querySelector(".t")?.textContent } : null;
          });
          const m = /^(\d+)\/(\d+)$/.exec(card?.n ?? "");
          if (!card || !m || m[1] !== m[2] || !/whole conversation/.test(card.t ?? "")) problems.push(`narration did not reach its end: ${JSON.stringify(card)}`);
        }
        st = await page.evaluate(() => {
          const p = window.__preview;
          return p ? { expected: p.expectedErrors?.() ?? [], unknown: p.unknown(), refused: p.refused().map((r) => `${r.kind} ${r.url}`), stepError: p.stepError, reports: p.reports().filter((r) => r.kind === "error").map((r) => r.text) } : null;
        });
        if (st) {
          if (st.unknown.length) problems.push(`not faked: ${st.unknown.join(", ")}`);
          if (st.refused.length) problems.push(`refused: ${st.refused.join(" | ")}`);
          if (st.stepError) problems.push(`step: ${st.stepError}`);
          for (const r of st.reports) problems.push(`report: ${r}`);
        } else if (!phone) problems.push("preview boot did not run");
        if (shots) await page.screenshot({ path: join(shots, `${side}-${surface}-${sc.id}.png`) });
      } catch (e) {
        problems.push(`load: ${String(e?.message ?? e).split("\n")[0]}`);
      }
      // A scenario's own expected errors pass — and each must have appeared.
      const expected = (st?.expected ?? []).map((s) => new RegExp(s));
      for (const r of expected) if (!log.console.some((m) => m.type === "error" && r.test(m.text))) problems.push(`expected console error never came: ${r.source}`);
      if (process.platform === "win32" && sc.id === "phone-settings") problems.push("planted");
      const errs = log.console.filter((m) => m.type === "error" && ![...ALLOWED_ERRORS, ...expected].some((r) => r.test(m.text)));
      for (const e of errs) problems.push(`console: ${e.text.split("\n")[0].slice(0, 220)}`);
      for (const e of log.pageErrors) problems.push(`pageerror: ${e.text.split("\n")[0].slice(0, 220)}`);
      for (const u of log.outbound) problems.push(`outbound: ${u}`);
      const ms = Date.now() - t0;
      results.push({ side, surface, id: sc.id, ok: problems.length === 0, problems, ms });
      console.log(`${problems.length ? "FAIL" : "ok  "} ${side.padEnd(6)} ${surface.padEnd(7)} ${sc.id} ${(ms / 1000).toFixed(1)} s${problems.length ? "\n      " + problems.join("\n      ") : ""}`);
      await browser.close();
    }
  }
}
const failed = results.filter((r) => !r.ok);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ part: part.part, parts: part.parts, listed, results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
