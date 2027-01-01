import { expect, test } from "vitest";
import { type CleanLine, cleanDictation, listenUrl, spotOf } from "../dictation";
import { codeAsSaid, lostWords, withNotation } from "../dictationGuard";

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

test("a phrase he began again, as the cleaner leaves it, is no lost word; a sentence, or a list that sounds alike, still is", async () => {
  // Made-up stumbles and the cleaner's own answers to them (12-31): 68% of them were thrown away.
  const fine: [string, string][] = [
    ["Did you figure out how to Did you figure out... How to get the, like, recording of the game?", "Did you figure out how to get the recording of the game?"],
    ["Could you send me the... Could you send me the link to the paper?", "Could you send me the link to the paper?"],
    ["How do I, how do I get the, uh, how do I get the picture to sit next to the text?", "How do I get the picture to sit next to the text?"],
    ["It would be nice if the, it would be really nice if the page remembered where I was.", "It would be really nice if the page remembered where I was."],
    ["I don't know if that's, I don't know if this is the right way.", "I don't know if this is the right way."],
    ["Go through the notes and, go through the notes from Tuesday.", "Go through the notes from Tuesday."],
    ["Okay so, um, okay so now I want to, now I want to add a second player.", "Okay, so now I want to add a second player."],
    ["Is there a way to... Is there any way to see the old version?", "Is there any way to see the old version?"],
  ];
  for (const [said, cleaned] of fine) expect(await cleanDictation("", said, "k", answers(cleaned)), said).toBe(cleaned);
  const lost: [string, string][] = [
    ["She likes apples, she likes pears.", "She likes pears."],
    ["Turn the big lamp on, turn the big lamp off again.", "Turn the big lamp off again."],
    ["I like that, I like the blue one.", "I like the blue one."],
    ["Call him, call the bank.", "Call the bank."],
    ["What it was, and what it will be.", "What it will be."],
    ["It works, it doesn't work.", "It doesn't work."],
    ["Do we do it, do we leave it?", "Do we leave it?"],
    ["The more we wait the more we pay and the more we worry.", "The more we pay and the more we worry."],
    ["I am what I am, you are what you are.", "I am what you are."],
    ["Can you look at the first page? Can you look at the second page too?", "Can you look at the second page too?"],
    ["Talk to him and to the boss.", "Talk to the boss."],
  ];
  for (const [said, cleaned] of lost) await expect(cleanDictation("", said, "k", answers(cleaned)), said).rejects.toThrow("dropped");
});

test("a word said again right takes the place of the wrong one; a list, a contrast and a detail added keep both", async () => {
  const fine: [string, string, string][] = [
    ["", "We need the curt list. Cart list. As like a side panel. It's not just for show.", "We need the cart list as a side panel. It's not just for show."],
    ["We need the curt list.", "Cart list.", "We need the cart list."],
    ["", "Put the lamp on the garden cable, garden table.", "Put the lamp on the garden table."],
    ["", "The meeting is in the small room. The big room.", "The meeting is in the big room."],
    ["I left the book at the library.", "At the lab.", "I left the book at the lab."],
    ["", "Send the file to Martin. Marta.", "Send the file to Marta."],
    ["", "We need three volunteers, four volunteers, for the morning.", "We need 4 volunteers for the morning."],
    ["", "Open the male app. Open the mail app.", "Open the mail app."],
  ];
  for (const [before, said, cleaned] of fine) expect(await cleanDictation(before, said, "k", answers(cleaned)), said).toBe(cleaned);
  const lost: [string, string][] = [
    ["Then bring the red pen, the blue pen, and the ruler.", "Then bring the blue pen, and the ruler."],
    ["We need more time. More money. More people.", "We need more money. More people."],
    ["We need more time. More money. More people.", "We need more time. More people."],
    ["It's not the left door. The right door.", "It's not the right door."],
    ["Turn the lamp on, turn the lamp off.", "Turn the lamp off."],
    ["Then turn the lamp on, turn the lamp off.", "Then turn the lamp off."],
    ["We painted the front door. The back door is next.", "We painted the back door is next."],
    ["It runs on the phone and on the laptop, on the big screen too.", "It runs on the phone and on the big screen too."],
    ["He reads novels, he reads poems.", "He reads poems."],
    ["We won the first game. We lost the second game.", "We lost the second game."],
    ["Bring apples, pears.", "Bring pears."],
  ];
  for (const [said, cleaned] of lost) await expect(cleanDictation("", said, "k", answers(cleaned)), said).rejects.toThrow("dropped");
});

/** The call beside a cleaning, which looks for formulas and code. */
const looks = (o: RequestInit) => String(JSON.parse(String(o.body)).instructions).startsWith("You find formulas");
const HANGS = (() => new Promise(() => {})) as unknown as typeof fetch;
/** Each call in turn gets the next of `ways` (the last one from then on). */
const inTurn = (...ways: (typeof fetch)[]) => {
  let n = 0;
  return Object.assign(((u: string, o: RequestInit) => (looks(o) ? answers("none")(u, o) : ways[Math.min(n++, ways.length - 1)]!(u, o))) as typeof fetch, { calls: () => n });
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

test("a formula or code read out loud is written as one in the cleaned words; what does not fit them stays words", () => {
  const f = (heard: string, cleaned: string, lines: string, near = "") => withNotation("", heard, cleaned, lines, near);
  expect(f("Um, so the estimator is lambda hat equals one over n sum of xi.", "So the estimator is lambda hat equals one over n sum of xi.", "lambda hat equals one over n sum of xi => $\\hat{\\lambda} = \\frac{1}{n}\\sum x_i$")).toBe("So the estimator is $\\hat{\\lambda} = \\frac{1}{n}\\sum x_i$.");
  // Its line may take in words around the formula: they stay.
  expect(f("The estimator is lambda hat.", "The estimator is lambda hat.", "the estimator is lambda hat => $\\hat{\\lambda}$")).toBe("The estimator is $\\hat{\\lambda}$.");
  expect(f("The lm function fits it.", "The lm function fits it.", "lm function => `lm`")).toBe("The `lm` function fits it.");
  expect(f("We get theta hat equals, uh, two x bar.", "We get theta hat equals two x bar.", "theta hat equals two x bar => $\\hat{\\theta} = 2\\bar{x}$")).toBe("We get $\\hat{\\theta} = 2\\bar{x}$.");
  // Each of two in its own place, and one that is said twice.
  expect(f("Is x bar near mu hat, or is x bar far off?", "Is x bar near mu hat, or is x bar far off?", "x bar => $\\bar{x}$\nmu hat => $\\hat{\\mu}$\nx bar => $\\bar{x}$")).toBe("Is $\\bar{x}$ near $\\hat{\\mu}$, or is $\\bar{x}$ far off?");
  for (const [heard, lines, near] of [
    ["The single curved one.", "single curved => $\\bar{x}$", ""],
    ["The load can be maximal.", "can be maximal => $C_{\\max}$", ""],
    ["A repetitive strain injury.", "repetitive strain injury => `repetitive_strain_injury`", "# Health\n"],
    ["What is the mean?", "What is the mean => $42 + \\sqrt{7}$", ""],
    ["Send it to main.", "none", ""],
    ["Send it to main.", "Sure! Here it is: send => it", ""],
  ] as const) expect(f(heard, heard, lines, near), heard).toBe(heard);
  // A correction reaches a formula that is there already, and only when it is all he said.
  const was = "It is $\\frac{1}{n}\\sum x_i$.";
  const fix = "one over n minus one => $\\frac{1}{n}\\sum x_i$ => $\\frac{1}{n-1}\\sum x_i$";
  expect(withNotation(was, "No, wait, one over n minus one.", `${was} No, wait, one over n minus one.`, fix)).toBe("It is $\\frac{1}{n-1}\\sum x_i$.");
  expect(withNotation(was, "Bob says one over n minus one.", `${was} Bob says one over n minus one.`, fix)).toContain(was);
});

test("prose is cleaned by the same call as ever; looking for formulas never holds it up for long or fails it", async () => {
  const both = (clean: typeof fetch, look: typeof fetch) => ((u: string, o: RequestInit) => (looks(o) ? look : clean)(u, o)) as typeof fetch;
  const heard = "Um, x bar is two.";
  const line = answers("x bar => $\\bar{x}$");
  expect(await cleanDictation("", heard, "k", both(answers("x bar is two."), line))).toBe("$\\bar{x}$ is two.");
  // The words were not cleaned: the formula in them is still one.
  expect(await cleanDictation("", heard, "k", both(answers("Paris."), line))).toBe("Um, $\\bar{x}$ is two.");
  expect(await cleanDictation("", heard, "k", both(answers("x bar is two."), down))).toBe("x bar is two.");
  const t = performance.now();
  expect(await cleanDictation("", heard, "k", both(answers("x bar is two."), HANGS))).toBe("x bar is two.");
  expect(performance.now() - t).toBeLessThan(900);
});

test("in code his words are typed as code, checked: no other name, nothing of its own, the line there kept", () => {
  const near = "import numpy as np\nsales = load(path)\nmodel = fit(sales)\n";
  const ok = (line: string, heard: string, answer: string) => codeAsSaid(line, "", heard, answer, near);
  expect(ok("    ", "Sales equals sales dropna.", "    sales = sales.dropna()")).toEqual({ text: "sales = sales.dropna()", why: null });
  expect(ok("    x = 1", "Print x.", "    x = 1\n    print(x)")).toEqual({ text: "\n    print(x)", why: null });
  expect(ok("", "For i in range ten.", "```python\nfor i in range(10):\n```")).toEqual({ text: "for i in range(10):", why: null });
  expect(ok("", "Comment, drop the empty rows because they break the plot.", "# drop the empty rows because they break the plot").why).toBeNull();
  expect(ok("", "Drop the empty rows because they break the plot.", "# drop the empty rows").why).toBe("it dropped words");
  expect(ok("    x = 1", "Print x.", "    x = 2\n    print(x)").why).toBe("it changed the line");
  expect(ok("", "Head of sales at zero.", "head(sales[0]").text).toBe("head(sales[0])");
  expect(ok("", "Print open paren quote a paren.", 'print("a)"').text).toBe('print("a)"');
  expect(ok("", "Head of sales comma.", "head(sales,").text).toBe("head(sales,");
  expect(ok("", "Sales two bracket two.", "sales(fit[2, 2)").why).toBe("its brackets do not match");
  expect(ok("", "Big equals two.", "sales = 2").why).not.toBeNull();
  expect(ok("", "Print x.", "import matplotlib.pyplot as plt\nplt.plot(x)\nplt.show()\nprint(x)").why).toBe("it added words");
});

test("code and formulas take one call, tried again when it does not fit; the document goes with it, only so much of it", async () => {
  const at = spotOf({ kind: "code", of: 'a"<b>\n.py', left: `${"y".repeat(5000)}\n    `, right: "z".repeat(5000) });
  expect([at.of, at.left!.length, at.right!.length]).toEqual(["ab.py", 3000, 800]);
  expect(spotOf(undefined)).toMatchObject({ kind: "prose", left: "", right: "" });
  expect(spotOf({ kind: "other", left: 5 })).toMatchObject({ kind: "prose", left: "" });
  const post = inTurn(answers("    total = 1"), answers("    print(x)"));
  expect(await cleanDictation("", "Print x.", "k", post, () => {}, 2000, at)).toBe("print(x)");
  expect(post.calls()).toBe(2);
  const math = spotOf({ kind: "math", of: "a.md", left: "so $\\alpha", right: "$" });
  expect(await cleanDictation("", "X squared.", "k", answers("\\alpha x^2"), () => {}, 2000, math)).toBe(" x^2");
});
