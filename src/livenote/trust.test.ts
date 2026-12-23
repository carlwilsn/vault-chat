import { expect, test } from "vitest";
import { answered, handsAfter, lostWords, newHands, given, guessesOf, guessesUnder, linksIn, lostClashes, lostGuesses, numbersIn, setNumbers, telling, twice, unsearched, unheld } from "./trust";
const code = (c: string) => `\`\`\`python run\n${c}\n\`\`\``;
test("a guess stays a guess through a rewrite", () => {
  const was = `A motel is [$127](guess "one room").\n${code("motel = 127  # guess\nrate = 55")}`;
  expect(lostGuesses(was, "A motel is $127 a night.")).toHaveLength(1);
  expect(lostGuesses(was, "About $127, a guess.")).toEqual([]);
  expect(lostGuesses(was, "A motel is [$127](https://a.b/c).")).toEqual([]);
  expect(lostGuesses(was, "It is $1,127 in all, 127.5 of it here.")).toEqual([]);
  expect(lostGuesses(was, code("motel = 140"))).toHaveLength(1);
  expect(lostGuesses(was, code("motel = 140  # guess"))).toEqual([]);
});
test("a result names the guesses it stands on, through names made above", () => {
  expect(guessesOf(["motel = 127  # guess\ngas = 215", "trip = gas + motel", "print(trip)\nprint('motel')", "print(gas)"])).toEqual([["motel"], ["motel"], ["motel"], []]);
});
test("links, without the code's and the punctuation", () => {
  expect(linksIn(`See [a](https://a.b/c_(d)/), https://x.y/z. ${"\n"}${code("u = 'https://no.no'")}`)).toEqual(["https://a.b/c_(d)", "https://x.y/z"]);
});
test("a typed number is followed when it says something", () => {
  expect(["8.33", "0.02", "2026", "1,800", "214", "0.114"].map(telling)).toEqual([true, false, false, false, true, true]);
  expect([given("8.33", numbersIn(["rate 8.333"])), given("8.33", ["8.9"]), given("22,941", ["22941"])]).toEqual([true, false, true]);
});
test("words written for other values say which", () => {
  expect(unheld("level=0.95, B=2000", { level: 0.95, B: 2000 })).toBeNull();
  expect(unheld("level=0.95", { level: 0.99 })).toBe("level is 0.99 now, not 0.95");
});
test("one number, one place: a guess typed beside the code that holds it is told", () => {
  const codes = ["room = 90   # guess: per night\ncar = 180  # guess: whole weekend\ntotal = car + room * 2"];
  expect(setNumbers(codes).get("room")).toEqual({ value: 90, guess: true, why: "per night" });
  expect(setNumbers([...codes, "room = car / 2"]).has("room")).toBe(false);
  expect(twice('Count on [$90 a night](guess "no price found").', codes)).toHaveLength(1);
  expect(twice("Count on {{room}} a night, [5 to 6 hours](guess).", codes)).toEqual([]);
});
test("a sourced number that may answer a guess names it", () => {
  const codes = ["room = 90   # guess: per night\ncar = 180  # guess: small, whole weekend"];
  expect(answered("A small car is [$43 a day](https://k.com/x), $129 for three.", codes)).toEqual(["car = 180 (small, whole weekend)"]);
  expect(answered("Two more people need a bigger car: [$90](https://k.com/x).", codes)).toEqual([]);
  expect(answered("A small car is {{car}}, from [$43 a day](https://k.com/x).", codes)).toEqual([]);
  expect(answered("It is [235 miles](https://k.com/x).", codes)).toEqual([]);
});
test("a source that disagrees is not left out", () => {
  const was = 'Hertz says [20](https://h.com/a), another desk [21](https://h.com/b "disagrees").';
  expect(lostClashes(was, "Hertz says [20](https://h.com/a).")).toEqual(["https://h.com/b"]);
  expect(lostClashes(was, "Settled: [21](https://h.com/b), the desk said.")).toEqual([]);
});
test("a total worked out from guesses is an estimate, through dicts, loops and share()", () => {
  const codes = ["car = 55  # guess: small\ngas = 3.67\nmiles = 440", "costs = {'Car': car * 3,\n  'Gas': miles * gas}\ntotal = sum(costs.values())\nshare(each=total / 2, gas=gas, fuel=round(miles * gas, 2))"];
  expect(["each", "gas", "fuel", "total", "car"].map((n) => guessesUnder(n, codes))).toEqual([["car"], [], [], ["car"], ["car"]]);
  expect(guessesOf(["a = 2  # guess", "print(f'{a * 2:.0f} each')", "print('a')"])).toEqual([["a"], ["a"], []]);
});

test("nothing found needs a search that had a word of it", () => {
  const row = "| L, Purple Line Express | $175 | no figure found |";
  expect(unsearched("", row, ["Metra UP-N on-time performance 2026"])).toEqual([row]);
  expect(unsearched("", row, ["CTA purple line express delays"])).toEqual([]);
  expect(unsearched(row, row, [])).toEqual([]);
  expect(unsearched("", "| L | not looked up |\nWe found the L is cheaper.", [])).toEqual([]);
});

test("what the person typed does not go; what an answer wrote may, also after they share a line", () => {
  const page = "# Train or car?\n\nJune 14 to August 20, Monday to Friday.\n\nBiking?\n\nPriya hates being late. I have a car, she doesn't.\n\nThe L is $175 each, biking is $0.\n", h = handsAfter("", "The L is $175 each, biking is $0.", newHands("", false));
  const put = "June 14 to August 20, Monday to Friday, every day.\n\nTake Metra.\n\n| Biking | no figure found |\n\n- Priya hates being late, and Metra is on time.\n", after = `# Train or car?\n\n${put}`;
  expect(lostWords(page, after, h).theirs).toEqual(["Priya hates being late. I have a car, she doesn't."]);
  const all = `${after}- I have a car, she doesn't.\n`, h2 = handsAfter(page, `${put}- I have a car, she doesn't.\n`, h);
  expect(lostWords(page, all, h)).toEqual({ theirs: [], unsure: [] });
  expect(lostWords(all, all.replace("no figure found", "70 min").replace("Take Metra.", "Take the L."), h2)).toEqual({ theirs: [], unsure: [] }); // an answer corrects its own lines, though one holds a word they typed
  expect(lostWords(all, all.replace("- Priya hates being late, and", "-"), h2).theirs).toEqual(["priya hates being late"]); // their sentence inside its line stays theirs
});
test("a page answers worked on before the list was kept: nobody knows whose a line is", () => {
  const page = "I hate buses.\n\nIt is {{days}} days.\n";
  expect(lostWords(page, "", newHands(page, false))).toEqual({ theirs: [], unsure: ["I hate buses.", "It is {{days}} days."] });
  expect(lostWords("I hate buses.", "", newHands("I hate buses.", false)).theirs).toEqual(["I hate buses."]);
});
