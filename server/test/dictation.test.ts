import { expect, test } from "vitest";
import { type CleanLine, cleanDictation, listenUrl } from "../dictation";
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
  const url = await listenUrl("dictation", "the-key", (async () => new Response(JSON.stringify({ token: "once" }))) as typeof fetch);
  expect(url).toContain("token=once");
  expect(url).not.toContain("the-key");
  // The names he says that the transcriber writes as other words ("poison process"); the provider's limits: 100, 1,000 characters.
  const terms = new URL(url).searchParams.getAll("keyterms");
  expect(terms).toEqual(expect.arrayContaining(["vault-chat", "Ctrl+K", "Poisson", "MLE"]));
  expect(terms.length <= 100 && terms.join("").length <= 1000).toBe(true);
  // A pause to think does not end his sentence; a call's still does, at the pause its kept sound is counted by.
  expect(new URL(url).searchParams.get("commit_strategy")).toBe("turn_prediction");
  const call = new URL(await listenUrl("call", "the-key", (async () => new Response(JSON.stringify({ token: "once" }))) as typeof fetch)).searchParams;
  expect([call.get("commit_strategy"), call.get("vad_silence_threshold_secs")]).toEqual(["vad", "0.5"]);
  await expect(listenUrl("dictation", null)).rejects.toThrow("Keys");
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

test("a word he broke off is no lost word, and because for 'cause no new one; the words around it still count", async () => {
  // From live transcripts of people talking (AMI meetings), 12-26: half of their cleanings were thrown away over these.
  const fine: [string, string][] = [
    ["I think it was just the produc- uh, just the production cost of the phone.", "I think it was just the production cost of the phone."],
    ["'Cause I took it from the feedback from y- from y- your report.", "Because I took it from the feedback from your report."],
    ["Double curved ca- curved cases.", "Double curved cases."],
    ["On new phones n- now they have pictures.", "On new phones now they have pictures."],
    ["Either some- something fairly neutral.", "Either something fairly neutral."],
    ["So that that's where we stop.", "So that's where we stop."],
    ["There will be a aged person.", "There will be an aged person."],
  ];
  for (const [said, cleaned] of fine) expect(await cleanDictation("", said, "k", answers(cleaned)), said).toBe(cleaned);
  const lost: [string, string][] = [
    ["It says simple here, but it should be advanced.", "It says advanced here, but it should be advanced."],
    ["Uh, they like recognisable shapes.", "They recognisable shapes."],
    ["Run the pre- and post-tests.", "Run the post-tests."],
    ["Use the red- light one.", "Use the light one."],
    ["We go on- off the main road.", "We go off the main road."],
    ["Run a T-test on it.", "Run a test on it."],
    ["Solve x - 3 for y.", "Solve 3 for y."],
    ["Give it its name.", "Give its name."],
    ["Find the cause of it.", "Find because of it."],
    ["Is any d- if you click off that square now. Is any difference?", "Is any difference?"],
  ];
  for (const [said, cleaned] of lost) await expect(cleanDictation("", said, "k", answers(cleaned)), said).rejects.toThrow(/dropped|added/);
});

const HANGS = (() => new Promise(() => {})) as unknown as typeof fetch;
/** Each call in turn gets the next of `ways` (the last one from then on). */
const inTurn = (...ways: (typeof fetch)[]) => {
  let n = 0;
  return Object.assign(((u: string, o: RequestInit) => ways[Math.min(n++, ways.length - 1)]!(u, o)) as typeof fetch, { calls: () => n });
};
const status = (s: number) => (async () => new Response("no", { status: s })) as typeof fetch;
const down = (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;

test("a cleaner that never answers, even past its abort or mid-answer, ends at the limit", async () => {
  const stalls = (async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) })) as unknown as typeof fetch;
  for (const post of [HANGS, stalls, inTurn(down, HANGS)]) {
    const log: CleanLine[] = [];
    const t = performance.now();
    await expect(cleanDictation("", "um hi", "k", post, (l) => log.push(l), 1000)).rejects.toThrow("in time");
    expect(performance.now() - t).toBeLessThan(1400);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ outcome: "timeout" });
  }
});

test("a quick failure is tried once more; a late one, a wrong key and the guard's are not", async () => {
  const run = async (post: ReturnType<typeof inTurn>) => {
    const log: CleanLine[] = [];
    const text = await cleanDictation("", "um hi secretword", "k", post, (l) => log.push(l)).catch(() => null);
    expect(log).toHaveLength(1);
    expect(JSON.stringify(log)).not.toContain("secretword");
    return { text, calls: post.calls(), ...log[0]! };
  };
  expect(await run(inTurn(status(503), answers("Hi secretword.")))).toMatchObject({ text: "Hi secretword.", calls: 2, outcome: "ok", tries: 2, why: "refused" });
  expect(await run(inTurn(down, answers("Hi secretword.")))).toMatchObject({ text: "Hi secretword.", calls: 2, outcome: "ok", why: "network" });
  expect(await run(inTurn(down))).toMatchObject({ text: null, calls: 2, outcome: "network", tries: 2 });
  expect(await run(inTurn(status(401)))).toMatchObject({ text: null, calls: 1, outcome: "refused", status: 401 });
  expect(await run(inTurn(answers("Hi.")))).toMatchObject({ text: null, calls: 1, outcome: "guard" });
  const late = (async () => (await new Promise((r) => setTimeout(r, 1200)), new Response("no", { status: 503 }))) as unknown as typeof fetch;
  expect(await run(inTurn(late))).toMatchObject({ calls: 1, outcome: "refused", tries: 1 });
});
