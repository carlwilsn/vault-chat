// The talker (server/talker.ts): the opening clause of a spoken reply, from a fast model, while the agent thinks.
import { describe, expect, it } from "vitest";
import { FILLER_RE, MAX_WORDS, alreadySaidNote, openingClause, pointsAtScreen, talkerOpener } from "../talker";

const stream = (parts: string[]) => async ({ onText }: { onText: (t: string) => boolean }) => {
  for (const p of parts) if (onText(p)) return;
};

describe("talker", () => {
  it("keeps only the opening clause: the first sentence, at most MAX_WORDS words; '-' is a pass", () => {
    expect(openingClause("Backprop is the chain rule, applied layer by layer. Then the weights move.")).toBe("Backprop is the chain rule, applied layer by layer.");
    expect(openingClause("-")).toBe("");
    expect(openingClause("Okay, Dijkstra's algorithm finds the shortest path.")).toBe("Dijkstra's algorithm finds the shortest path.");
    expect(openingClause("  ")).toBe("");
    const long = openingClause(Array.from({ length: 30 }, (_, i) => `w${i}`).join(" "));
    expect(long.split(" ").length).toBe(MAX_WORDS);
    expect(openingClause("**Softmax** turns scores into probabilities.")).toBe("Softmax turns scores into probabilities.");
  });

  it("races Gemini and GPT-4o mini, keeps the first to answer, stops at the first sentence; one erroring costs nothing; no key: no opener", async () => {
    const late = async ({ onText, signal }: { onText: (t: string) => boolean; signal: AbortSignal }) => {
      await new Promise((r) => setTimeout(r, 50));
      if (!signal.aborted) onText("Too late.");
    };
    const r = await talkerOpener({ line: "what's softmax", recent: [], keys: { google: "g", openai: "o" }, impl: { gemini: stream(["Softmax turns", " scores into probabilities.", " And more."]), openai: late as any } });
    expect(r).toMatchObject({ text: "Softmax turns scores into probabilities.", provider: "gemini" });
    const f = await talkerOpener({
      line: "x", recent: [], keys: { google: "g", openai: "o" },
      impl: { gemini: async () => { throw new Error("HTTP 503"); }, openai: stream(["It maps scores to probabilities."]) },
    });
    expect(f).toMatchObject({ text: "It maps scores to probabilities.", provider: "openai" });
    // A pass from the faster one leaves the other's line; two passes are silence.
    const later = async ({ onText }: any) => { await new Promise((r) => setTimeout(r, 30)); onText("Hey, I'm here."); };
    const p = await talkerOpener({ line: "Hello? No.", recent: [], keys: { google: "g", openai: "o" }, impl: { gemini: later as any, openai: stream(["-"]) } });
    expect(p).toMatchObject({ text: "Hey, I'm here.", provider: "gemini" });
    const both = await talkerOpener({ line: "hm", recent: [], keys: { google: "g", openai: "o" }, impl: { gemini: stream(["-"]), openai: stream(["-"]) } });
    expect(both.text).toBe("");
    const none = await talkerOpener({ line: "x", recent: [], keys: { google: null, openai: null } });
    expect(none.text).toBe("");
  });

  it("the agent is told what was already said, to continue from it and correct it if wrong", () => {
    const n = alreadySaidNote("Softmax turns scores into probabilities.");
    expect(n).toContain("«Softmax turns scores into probabilities.»");
    expect(n).toMatch(/don't repeat/);
    expect(n).toMatch(/correct it/);
    expect(FILLER_RE.test("Great question.")).toBe(true);
    expect(FILLER_RE.test("Softmax turns scores into probabilities.")).toBe(false);
  });

  it("a line pointing at his screen goes to the agent alone (the talker can't see it)", () => {
    for (const l of ["What's this?", "Why line seven?", "Is this proof right?", "what is that", "Explain this formula", "Wait, why that?", "Where were we?", "What were we doing last time?"]) expect(pointsAtScreen(l), l).toBe(true);
    for (const l of ["What's a gradient?", "Explain how backpropagation works, in detail.", "Why does momentum help?", "What is big O notation?", "Wait, why is that?", "Hold on, what does that mean?"]) expect(pointsAtScreen(l), l).toBe(false);
  });
});
