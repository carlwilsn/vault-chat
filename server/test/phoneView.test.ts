// The phone's parity (report 35: Send draft, notes filter/search, the note editor's unsaved text and the Settings sheet
// were 0 in read, change and watch): the phone says what it shows (POST /api/v1/phone/view → box:links devices
// phone.view, its watch fires on a change), and box:links setPhone changes it through the phone's own functions
// (a "phone.set" signal on its feed, phone/src/boot.ts applySet).
import { afterAll, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalFeed, setFeedVaults } from "../convlog/log";
import { linkOpened, linkStates, onLinkChanged, phoneViewOf, resetLinks, setDeviceView } from "../deviceLink";
import { actBoxOffer, readBoxOffer } from "../boxOffers";

const vault = mkdtempSync(join(tmpdir(), "vc-phoneview-"));
afterAll(() => rmSync(vault, { recursive: true, force: true }));

it("the phone's view is bounded: page, sheet, notes filter and search, editor text, Send draft", () => {
  const v = phoneViewOf({ page: "notes", sheet: "settings", notes: { filter: "resolved", search: "milk" }, editor: { note: "n1", title: "T", body: "x".repeat(9000), unsaved: true }, send: { photos: 99, to: "main", text: "hi" }, junk: 1 });
  expect(v).toMatchObject({ page: "notes", sheet: "settings", notes: { filter: "resolved", search: "milk" }, editor: { note: "n1", title: "T", unsaved: true }, send: { photos: 8, to: "main", text: "hi" } });
  expect((v.editor as { body: string }).body.length).toBe(4000);
  expect(v).not.toHaveProperty("junk");
  expect(phoneViewOf({ page: "nope" })).toMatchObject({ page: "alerts", notes: { filter: "open", search: null } });
  expect(phoneViewOf({})).not.toHaveProperty("editor");
});

it("Carl's change on the phone is read in box:links and wakes its watch", async () => {
  resetLinks();
  let woke = 0;
  const off = onLinkChanged(() => woke++);
  setDeviceView("phone", phoneViewOf({ page: "send", send: { photos: 2, to: "main", text: "look" } }));
  await new Promise((r) => setTimeout(r, 10));
  expect(woke).toBeGreaterThan(0);
  const devices = (await readBoxOffer({ vault } as never, "box:links")).state!.devices as Record<string, { view?: Record<string, unknown> }>;
  expect(devices.phone.view).toMatchObject({ page: "send", send: { photos: 2, text: "look" } });
  // The same view again: no wake.
  const was = woke;
  setDeviceView("phone", phoneViewOf({ page: "send", send: { photos: 2, to: "main", text: "look" } }));
  await new Promise((r) => setTimeout(r, 10));
  expect(woke).toBe(was);
  off();
});

it("setPhone sends the change to the open phone as one phone.set signal, and refuses when it is closed", async () => {
  resetLinks();
  setFeedVaults(vault, () => [vault]);
  const closed = await actBoxOffer({ vault } as never, "box:links", "setPhone", { page: "notes" });
  expect(closed.ok).toBe(false);
  const leave = linkOpened(vault, "phone");
  try {
    expect(linkStates().phone.control).toBe("up");
    const from = globalFeed(vault).latest();
    const r = await actBoxOffer({ vault } as never, "box:links", "setPhone", { filter: "resolved", search: "milk", editor: { open: "new", title: "T", body: "b" } });
    expect(r.ok).toBe(true);
    const sig = globalFeed(vault).after(from).events.map((e) => (e as { signal?: Record<string, unknown> }).signal).find((s) => s?.type === "phone.set");
    expect(sig).toMatchObject({ filter: "resolved", search: "milk", editor: { open: "new", title: "T", body: "b" } });
  } finally {
    leave();
  }
});
