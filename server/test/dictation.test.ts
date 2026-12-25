import { expect, test } from "vitest";
import { cleanDictation, listenUrl } from "../dictation";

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
