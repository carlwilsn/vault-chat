// The Calendar app's .ics engine and its actions (apps/Calendar/app.html), run as the app runs them: the page's own script.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { KERNEL, actionsOf } from "../../src/apps/model";

process.env.TZ = "America/New_York";
const c: any = vm.createContext({ TextEncoder, console });
vm.runInContext(`${KERNEL};var K=vcAppKernel();var actions=o=>K.define(o);${actionsOf(readFileSync(join(import.meta.dirname, "../../apps/Calendar/app.html"), "utf8"))};globalThis.ICS=ICS`, c);
const { ICS, K } = c;
const now = Date.UTC(2026, 11, 20, 12);
const run = (name: string, args: object, text: string | null) => { const r = K.run(name, args, "text", text, { now, seed: 5, who: "agent", use() {} }); return { text: (r.text ?? text) as string, result: JSON.parse(JSON.stringify(r.result)) }; };
const list = (text: string, from: string, to: string) => run("list", { from, to }, text).result as any[];

// What other calendars write: zones, folded lines, alarms, fields this app does not know, an odd attendee.
const FILE = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Someone Else//Cal 9//EN
X-WR-CALNAME:Mine; and more
BEGIN:VTIMEZONE
TZID:America/New_York
BEGIN:STANDARD
DTSTART:20071104T020000
TZOFFSETFROM:-0400
TZOFFSETTO:-0500
RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:swim@x
DTSTAMP:20261201T000000Z
DTSTART;TZID=America/New_York:20261201T070000
DTEND;TZID=America/New_York:20261201T074500
RRULE:FREQ=WEEKLY;BYDAY=TU,TH
EXDATE;TZID=America/New_York:20261210T070000
SUMMARY:Swim
X-MOZ-LASTACK:20261130T000000Z
ATTENDEE;CN="Lee, Sam";ROLE=REQ-PARTICIPANT:mailto:sam@example.com
DESCRIPTION:Bring the goggles\\, the towel and a very long sentence that has t
 o be folded because it does not fit\\nin one line of the file
BEGIN:VALARM
ACTION:DISPLAY
TRIGGER:-PT15M
DESCRIPTION:Swim soon
END:VALARM
SEQUENCE:3
END:VEVENT
BEGIN:VEVENT
UID:swim@x
RECURRENCE-ID;TZID=America/New_York:20261217T070000
DTSTAMP:20261201T000000Z
DTSTART;TZID=America/New_York:20261217T090000
DTEND;TZID=America/New_York:20261217T094500
SUMMARY:Swim (late)
END:VEVENT
BEGIN:VEVENT
UID:trip@x
DTSTAMP:20261201T000000Z
DTSTART;VALUE=DATE:20261223
DTEND;VALUE=DATE:20261227
SUMMARY:Lake Placid
GEO:44.27;-73.98
END:VEVENT
BEGIN:VEVENT
UID:call@x
DTSTAMP:20261201T000000Z
DTSTART:20261222T190000Z
DURATION:PT30M
SUMMARY:Call
END:VEVENT
BEGIN:VTODO
UID:todo@x
SUMMARY:Not an event
END:VTODO
END:VCALENDAR
`;
const crlf = FILE.replace(/\n/g, "\r\n");
/** Every line of `a` still in `b`, in order, but for the ones that match `but`. */
const kept = (a: string, b: string, but: RegExp) => { const B = b.split("\n"); let i = 0; for (const l of a.split("\n")) { if (but.test(l)) continue; const j = B.indexOf(l, i); if (j < 0) return l; i = j + 1; } return null; };

describe("the calendar's file", () => {
  it("shows what the file says, in Carl's time", () => {
    expect(list(crlf, "2026-12-08", "2026-12-23").map((e) => [e.title, e.start, e.end])).toEqual([
      ["Swim", "2026-12-08T07:00", "2026-12-08T07:45"], ["Swim", "2026-12-15T07:00", "2026-12-15T07:45"], ["Swim (late)", "2026-12-17T09:00", "2026-12-17T09:45"],
      ["Swim", "2026-12-22T07:00", "2026-12-22T07:45"], ["Call", "2026-12-22T14:00", "2026-12-22T14:30"], ["Lake Placid", "2026-12-23", "2026-12-26"]]);
  });
  it.each([["CRLF", crlf], ["LF", FILE]])("changes only the lines it is about (%s)", (_n, file) => {
    const { text } = run("change", { id: "trip@x", title: "Lake Placid, with Sam; and Lee", start: "2026-12-24" }, file);
    expect(kept(file, text, /Lake Placid|DTSTAMP|2026122[37]/)).toBeNull();
    expect(text).toContain("SUMMARY:Lake Placid\\, with Sam\\; and Lee");
    expect(list(text, "2026-12-24", "2026-12-24")[0]).toMatchObject({ title: "Lake Placid, with Sam; and Lee", start: "2026-12-24", end: "2026-12-27" });
    expect(text.includes("\r\n")).toBe(file.includes("\r\n"));
    expect(/[^\r]\n/.test(text)).toBe(!file.includes("\r\n"));
  });
  it("moves one day of a repeat and keeps all its other fields; the others stay", () => {
    const { text, result } = run("change", { id: "swim@x", on: "2026-12-22T07:00", start: "2026-12-23T08:00" }, crlf);
    expect(result).toBe("Swim is now Wed, Dec 23, 8:00 am");
    expect(kept(crlf, text, /^(SEQUENCE:3|DTSTAMP)/)).toBeNull();
    expect(list(text, "2026-12-20", "2026-12-24").filter((e) => e.title === "Swim").map((e) => e.start)).toEqual(["2026-12-23T08:00", "2026-12-24T07:00"]);
    expect(text.match(/ATTENDEE/g)).toHaveLength(2); expect(text.match(/BEGIN:VALARM/g)).toHaveLength(2);
    // and that day again, then taken off
    const back = run("change", { id: "swim@x", on: "2026-12-23T08:00", start: "2026-12-22T06:30" }, text).text;
    expect(list(back, "2026-12-20", "2026-12-24").filter((e) => e.title === "Swim").map((e) => e.start)).toEqual(["2026-12-22T06:30", "2026-12-24T07:00"]);
    const off = run("remove", { id: "swim@x", on: "2026-12-22" }, back).text;
    expect(list(off, "2026-12-20", "2026-12-24").filter((e) => e.title === "Swim").map((e) => e.start)).toEqual(["2026-12-24T07:00"]);
  });
  it("moves every day of a repeat, with its exceptions", () => {
    const { text } = run("change", { id: "swim@x", on: "2026-12-08", all: true, start: "2026-12-09T08:00" }, crlf);
    expect(text).toContain("BYDAY=WE,FR");
    expect(list(text, "2026-12-01", "2026-12-18").filter((e) => /Swim/.test(e.title)).map((e) => [e.title, e.start])).toEqual([
      ["Swim", "2026-12-02T08:00"], ["Swim", "2026-12-04T08:00"], ["Swim", "2026-12-09T08:00"], ["Swim", "2026-12-16T08:00"], ["Swim (late)", "2026-12-17T09:00"]]);
  });
  it("puts events in, whole days and repeats, and takes them out leaving the file as it was", () => {
    const a = run("add", { title: "Dinner, 7; \\o/ 🍕\nat home", start: "2026-12-24T19:00", place: "x".repeat(200) }, crlf);
    expect(a.result).toMatch(/is on Thu, Dec 24 at 7:00 pm/);
    expect(a.text.split("\r\n").filter((l) => !crlf.includes(l)).every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    const e = list(a.text, "2026-12-24", "2026-12-24").find((x) => /Dinner/.test(x.title));
    expect(e).toMatchObject({ title: "Dinner, 7; \\o/ 🍕\nat home", end: "2026-12-24T20:00", place: "x".repeat(200) });
    expect(run("remove", { id: e.id }, a.text).text).toBe(crlf);
    const b = run("add", { title: "Away", start: "2026-12-28", end: "2026-12-30", allDay: true }, null).text;
    expect(list(b, "2026-12-27", "2026-12-31")).toMatchObject([{ start: "2026-12-28", end: "2026-12-30", allDay: true }]);
    const r = run("add", { title: "Rent", start: "2026-12-31T09:00", repeat: "every month" }, null).text;
    expect(list(r, "2027-01-01", "2027-05-31").map((x) => x.start.slice(0, 10))).toEqual(["2027-01-31", "2027-03-31", "2027-05-31"]);
  });
  it("keeps 9 am at 9 am across the change of clocks", () => {
    const r = run("add", { title: "Walk", start: "2027-03-12T09:00", repeat: "every day" }, null).text;
    expect(list(r, "2027-03-13", "2027-03-15").map((x) => x.start.slice(11))).toEqual(["09:00", "09:00", "09:00"]);
  });
  it("draws the rules calendars write", () => {
    const at = (rule: string, from: string, to: string, start = "20260106T090000") => list(FILE.replace(/BEGIN:VEVENT[\s\S]*END:VEVENT\n/, `BEGIN:VEVENT\nUID:r\nDTSTART:${start}\nDTEND:${start}\nRRULE:${rule}\nSUMMARY:r\nEND:VEVENT\n`), from, to).map((e) => e.start.slice(5, 10));
    expect(at("FREQ=MONTHLY;BYDAY=1TU", "2026-02-01", "2026-04-30")).toEqual(["02-03", "03-03", "04-07"]);
    expect(at("FREQ=MONTHLY;BYDAY=-1FR", "2026-02-01", "2026-04-30")).toEqual(["02-27", "03-27", "04-24"]);
    expect(at("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", "2026-01-12", "2026-02-05")).toEqual(["01-19", "01-21", "02-02", "02-04"]);
    expect(at("FREQ=DAILY;COUNT=3", "2026-01-01", "2026-02-05")).toEqual(["01-06", "01-07", "01-08"]);
    expect(at("FREQ=DAILY;UNTIL=20260108T000000Z", "2026-01-01", "2026-02-05")).toEqual(["01-06", "01-07"]);
    expect(at("FREQ=YEARLY;BYMONTH=11;BYDAY=4TH", "2026-11-01", "2026-12-05")).toEqual(["11-26"]);
  });
  it("says what is wrong, in words", () => {
    expect(() => run("list", {}, "hello")).toThrow(/line 1 should be BEGIN:VCALENDAR/);
    expect(() => run("list", {}, crlf.slice(0, 900))).toThrow(/cut off/);
    expect(() => run("change", { id: "swim@x", title: "x" }, crlf)).toThrow(/repeats: say which day/);
    expect(() => run("remove", { id: "gone" }, crlf)).toThrow(/no longer in the calendar/);
    expect(() => run("change", { id: "call@x", end: "2026-12-22T13:00" }, crlf)).toThrow(/end before it starts/);
    expect(() => run("change", { id: "swim@x", on: "2026-12-12", title: "x" }, crlf)).toThrow(/not on Sat, Dec 12/);
  });
  it("says what is next", () => {
    expect(run("glance", {}, crlf).result).toBe("Next: Swim, Tue, Dec 22 at 7:00 am");
  });
});
