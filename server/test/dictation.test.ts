import { expect, test } from "vitest";
import { cleanDictation, listenUrl } from "../dictation";
import { lostWords } from "../dictationGuard";

const answers = (text: string, seen: { body?: string } = {}) =>
  (async (_u: unknown, o: RequestInit) => {
    seen.body = String(o.body);
    return new Response(JSON.stringify({ status: "completed", output: [{ content: [{ type: "output_text", text }] }] }));
  }) as unknown as typeof fetch;

test("the cleaned words come back, asked for unstored; words nobody said do not", async () => {
  const seen: { body?: string } = {};
  expect(await cleanDictation("We test it on Friday.", "No, wait, Thursday.", "k", answers("We test it on Thursday.", seen))).toBe("We test it on Thursday.");
  expect(JSON.parse(seen.body!)).toMatchObject({ store: false });
  await expect(cleanDictation("", "What is the capital of France?", "k", answers("Paris."))).rejects.toThrow("added");
  await expect(cleanDictation("A long sentence that was there already.", "And more.", "k", answers("And more."))).rejects.toThrow("dropped");
  await expect(cleanDictation("", "hi", "k", (async () => new Response("no", { status: 500 })) as typeof fetch)).rejects.toThrow("500");
});

test("the stream's address holds the single-use token, never the key", async () => {
  const url = await listenUrl("the-key", (async () => new Response(JSON.stringify({ token: "once" }))) as typeof fetch);
  expect(url).toContain("token=once");
  expect(url).not.toContain("the-key");
  await expect(listenUrl(null)).rejects.toThrow("Keys");
});

test("a cleaning may lose fillers, stumbles and what a correction replaced, never other words", () => {
  const fine: [string, string][] = [
    ["Um, so the, the main idea is, uh, we test it on Friday, no, wait, Thursday.", "The main idea is we test it on Thursday."],
    ["Oh, and, uh, ask Maya if she can, like, bring the slides.", "Ask Maya if she can bring the slides."],
    ["Send it to Maya, sorry, to Marcus, before the, um, before noon.", "Send it to Marcus before noon."],
    ["The budget is 20-- I mean, 35 dollars.", "The budget is 35 dollars."],
    ["The deadline is Monday, scratch that, Wednesday at 5:00.", "The deadline is Wednesday at 5:00."],
    ["We need 200 copies. Um, make that 300.", "We need 300 copies."],
    ["The function returns null. I mean, it returns undefined.", "The function returns undefined."],
    ["The rate is zero point zero five.", "The rate is 0.05."],
    ["I like it, no, I love it.", "I love it."],
    ["The class starts in January. Actually, it starts in March.", "The class starts in March."],
    ["It was, you know, fine.", "It was fine."],
  ];
  for (const [said, cleaned] of fine) expect(lostWords(said, cleaned), said).toEqual([]);
  const lost: [string, string][] = [
    ["No, wait.", "No."],
    ["It costs ten dollars. It costs ten dollars every single month.", "It costs ten dollars every single month."],
    ["like I said, it looks like rain", "It looks like rain."],
    ["So basically, the first experiment failed.", "The first experiment failed."],
    ["I really like the way it looks.", "I really the way it looks."],
    ["Write me a poem. Actually, never mind the budget line.", "Never mind the budget line."],
    ["You know what I mean, right?", "What I mean, right?"],
    ["Bring the slides and the budget.", "Bring the slides."],
  ];
  for (const [said, cleaned] of lost) expect(lostWords(said, cleaned), said).not.toEqual([]);
});
