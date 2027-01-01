// A picture the app draws never drags as the browser's ghost of itself, nor a link around one (Carl 01-01: a picture
// in the chat dragged, and a drop of it did nothing). The rule is src/App.css's own, dragged with a real mouse.
import { afterAll, beforeAll, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers";
import { openPage } from "../headless";

const RULES = readFileSync(join(ROOT, "src/App.css"), "utf8").match(/^ *[^\n{}]*\{[^{}]*-webkit-user-drag[^{}]*\}/gm) ?? [];
const IMG = `<img width="60" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='60' height='40'/%3E">`;
const ROWS = [
  IMG,
  `<a href="https://x.test">${IMG} its words</a>`,
  `<a href="https://x.test">only words</a>`,
  `<div draggable="true">${IMG} a handle</div>`,
  `<span>before</span> ${IMG} <span>after</span>`,
].map((h, i) => `<div style="position:absolute;left:20px;top:${20 + i * 80}px;white-space:nowrap">${h}</div>`).join("");

let page: Awaited<ReturnType<typeof openPage>>;
const ev = async (js: string) => (await page.call("Runtime.evaluate", { expression: js, returnByValue: true })).result.value;
/** Press at a point of row `n`, move right, let go: what the browser began to drag, and the words selected. */
async function drag(n: number, dx: number, to = 400): Promise<string> {
  await ev("began=[];getSelection().removeAllRanges()");
  // On the words' line: a row's last 10 px (a picture stands on it too).
  const y = await ev(`Math.round(document.body.children[${n}].getBoundingClientRect().bottom) - 10`);
  const at = (type: string, x: number) => page.call("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
  await at("mousePressed", 20 + dx);
  for (let i = 1; i <= 8; i++) await at("mouseMoved", 20 + dx + ((to - 20 - dx) * i) / 8);
  await at("mouseReleased", to);
  return ev("began.join()+'|'+getSelection().toString().replace(/\\s+/g,' ').trim()");
}
const open = async (css: string) => {
  const html = `<!doctype html><style>${css}</style><body>${ROWS}<script>var began=[];addEventListener("dragstart",function(e){began.push(e.target.nodeName);e.preventDefault()})</script>`;
  await ev(`document.open();document.write(${JSON.stringify(html)});document.close()`);
  await ev("new Promise(function(r){setTimeout(r,300)})");
};

beforeAll(async () => {
  page = await openPage(900, 600);
});
afterAll(() => page?.close());

it("without the rule a picture, and a link around one, drag (so the mouse here is one that can)", async () => {
  await open("");
  expect(await drag(0, 10)).toBe("IMG|");
  expect(await drag(1, 10)).toBe("IMG|");
  expect(await drag(1, 90)).toBe("A|");
});

it("with the app's rule neither does; a link of words, a handle with a picture in it and a selection across one still do", async () => {
  expect(RULES).toHaveLength(1);
  await open(RULES.join("\n"));
  expect(await drag(0, 10)).toBe("|");
  expect((await drag(1, 10)).split("|")[0]).toBe("");
  expect((await drag(1, 90)).split("|")[0]).toBe("");
  expect(await drag(2, 10)).toBe("A|");
  expect(await drag(3, 10)).toBe("DIV|");
  expect(await drag(4, 1, await ev("Math.round(document.body.children[4].getBoundingClientRect().right) - 1"))).toBe("|before after");
});
