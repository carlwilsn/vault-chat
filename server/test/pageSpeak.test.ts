// A page's speech (vc.speak → the live gateway's speak → server/voiceBrain.ts speakText).
import { describe, expect, it } from "vitest";
import { wordStarts } from "../voiceBrain";

describe("page speech", () => {
  it("each spoken word's start comes from ElevenLabs' character times", () => {
    const chars = [..."Hi, x2 there."];
    expect(wordStarts(chars, chars.map((_, i) => i * 0.1))).toEqual([0, 400, 700]);
  });
});

import { toSpeech } from "../speakable";
describe("a page's data in a spoken reply", () => {
  it("a JSON block says nothing; code still says it is there", () => {
    expect(toSpeech('First the update.\n\n```stage\n{"items": {"a": {"html": "$m_t$"}}}\n```\n\nThat is momentum.')).toBe("First the update. That is momentum.");
    expect(toSpeech("Here:\n\n```python\nx = 1\n```\n\nDone.")).toBe("Here: There's a python code block in the chat. Done.");
  });
});
