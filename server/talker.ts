// The talker: the opening clause of a spoken reply, said while the agent (Claude Code, the thinker) is still thinking.
// Glue, like speakable.ts: one stateless streaming call with no tools and no memory, to a fast model (Gemini 2.5
// Flash-Lite, thinking off, and GPT-4o mini, raced: the first to answer is said). Not a second agent: it never acts, never answers past its
// clause, and the agent is told its words ("already said to Carl") and continues from them, correcting them if wrong.
// Why: Claude Code's first token is 0.84-1.3 s after the prompt and it always thinks first (bench-after.md), so the
// first word of a call's reply came 2.5 s after he stopped; this model's first token is 0.43 s p50 on the box
// (talker/ttft.py, 12 calls). Keys by name from the key store (GOOGLE_API_KEY, OPENAI_API_KEY), never logged.

export type TalkerKeys = { google: string | null; openai: string | null };
export type TalkerLine = { role: "carl" | "you"; text: string };
export type TalkerResult = { text: string; provider: "gemini" | "openai" | null; firstMs: number | null; ms: number; error?: string };

export const GEMINI_MODEL = "gemini-2.5-flash-lite";
export const OPENAI_MODEL = "gpt-4o-mini";
/** The clause ends at the first sentence end, or after this many words (a clause, not an answer). */
export const MAX_WORDS = 14;
/** Past this the opener is not worth having (the agent's own words come next anyway). */
export const TIMEOUT_MS = 1_500;

export const TALKER_RULES = `You say the first few words of a spoken reply to Carl, out loud, on a live voice call with his assistant and pair programmer. A stronger model continues right after you, sees your words, and gives the substance.
Say ONE short opening clause, 4 to 12 words, that already starts the actual answer: frame it or give its first idea.
Never filler: no "great question", "let me think", "sure", "so", "okay", "absolutely", "good one", no restating his question.
Never promise or report a result, never claim you looked at, ran, opened, checked or changed anything, never give numbers or specifics you are not sure of. Keep it content-light and safe; the next model will give details.
If answering needs something done or looked up first (run, open, check, read, search, change, write a file, his notes, today's changes), say only what is starting, in under six words ("Looking at today's commits."), never the answer.
You never see his screen, his files or his selection: when he points at something ("what's this?", "line seven", "this proof"), say only what is starting ("Looking at it."), never a guess at what it is.
Only a bare greeting, or him checking that you hear him ("Hello?"), is answered "Hey, I'm here.".
A line that breaks off halfway ("I was going to-") is answered "Go on.".
If he asks for a result you are not sure of (a sum, a fact), say only what is starting ("Working that out."), never the result.
Only if no reply is wanted (he is just listening or thinking aloud), output exactly: -
Plain spoken words only: no markdown, no lists, no symbols or math notation.`;

/** The words to say, cut to the opening clause: the first sentence, at most MAX_WORDS words. "" when there is none. */
export function openingClause(text: string): string {
  const t = text.replace(/\s+/g, " ").replace(/[*_`#]/g, "").trim();
  if (!t || /^-+\.?$/.test(t)) return "";
  // A filler word in front ("Okay, Dijkstra's algorithm…"): dropped, the clause starts with its content.
  const bare = t.replace(/^(?:(?:okay|ok|so|well|sure|alright|right|yes|yeah)[,.!]?\s+)+/i, "");
  if (bare !== t && bare) return openingClause(bare.charAt(0).toUpperCase() + bare.slice(1));
  const m = /^(.+?[.!?])(?=\s|$)/.exec(t);
  let s = (m ? m[1] : t).trim();
  const words = s.split(" ");
  if (words.length > MAX_WORDS) s = words.slice(0, MAX_WORDS).join(" ").replace(/[,;:]$/, "") + ",";
  return s;
}

/** He points at something on his screen ("What's this?", "Why line seven?", "this proof", "that error"): the talker can't
 *  see it, and guessed wrong when it tried ("a code snippet" for a homework PDF). Those lines go to the agent alone. */
export const POINTS_RE = /\b(?:what(?:'s| is| are)|why|how)\s+(?:this|that|these|those|here|it)\b|\bline\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b|\b(?:this|that|these|those)\s+(?:file|page|code|line|function|error|proof|equation|formula|part|step|term|slide|selection|diagram|plot|graph|output|test|one)\b/i;
/** He asks about earlier sessions ("Where were we?"): the talker has no memory of them. */
export const RECALL_RE = /\b(?:where were we|what were we (?:doing|on|talking about)|last time|pick (?:it )?up where|where did we (?:leave|stop))\b/i;
export const pointsAtScreen = (line: string): boolean => POINTS_RE.test(line) || RECALL_RE.test(line);

/** A filler opener (what the rules forbid): counted by the bench, never said twice in a row by design. */
export const FILLER_RE = /^(?:great|good|nice|interesting) (?:question|one)|^let me (?:think|see)|^(?:sure|okay|ok|so|absolutely|alright|well|hmm)\b[,.!]?\s*$/i;

function prompt(line: string, recent: TalkerLine[]): string {
  const ctx = recent.slice(-6).map((l) => `${l.role === "carl" ? "Carl" : "Assistant"}: ${l.text.replace(/\s+/g, " ").slice(0, 400)}`).join("\n");
  return `${ctx ? `The conversation so far (latest last):\n${ctx}\n\n` : ""}Carl just said: "${line}"\n\nYour opening clause (or -):`;
}

async function sse(r: Response, pick: (j: any) => string, onText: (t: string) => boolean): Promise<void> {
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const d = line.slice(5).trim();
      if (d === "[DONE]") return;
      let j: any;
      try {
        j = JSON.parse(d);
      } catch {
        continue;
      }
      if (onText(pick(j))) {
        void reader.cancel().catch(() => {});
        return;
      }
    }
  }
}

type Call = (b: { line: string; recent: TalkerLine[]; key: string; signal: AbortSignal; onText: (t: string) => boolean }) => Promise<void>;

const gemini: Call = async ({ line, recent, key, signal, onText }) => {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: TALKER_RULES }] },
      contents: [{ role: "user", parts: [{ text: prompt(line, recent) }] }],
      generationConfig: { maxOutputTokens: 40, temperature: 0.4, thinkingConfig: { thinkingBudget: 0 } },
    }),
    signal,
  });
  await sse(r, (j) => (j?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? "").join(""), onText);
};

const openai: Call = async ({ line, recent, key, signal, onText }) => {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: OPENAI_MODEL, stream: true, max_completion_tokens: 40, temperature: 0.4, messages: [{ role: "system", content: TALKER_RULES }, { role: "user", content: prompt(line, recent) }] }),
    signal,
  });
  await sse(r, (j) => j?.choices?.[0]?.delta?.content ?? "", onText);
};

/** The opening clause for `line` (text "" when the talker passes or fails: the agent speaks first, as before). Both
 *  models are asked at once and the first to start answering is kept (the other is cancelled): either one's slow tail or
 *  error (Gemini answered 429 on the box at night, 2026-12-02) costs nothing. A few dozen tokens each. */
export async function talkerOpener(o: { line: string; recent: TalkerLine[]; keys: TalkerKeys; signal?: AbortSignal; impl?: { gemini?: Call; openai?: Call } }): Promise<TalkerResult> {
  const t0 = Date.now();
  const tries = ([
    ["gemini", o.impl?.gemini ?? gemini, o.keys.google],
    ["openai", o.impl?.openai ?? openai, o.keys.openai],
  ] as [TalkerResult["provider"], Call, string | null][]).filter(([, , key]) => !!key);
  if (!tries.length) return { text: "", provider: null, firstMs: null, ms: 0, error: "no key" };
  const acs = tries.map(() => new AbortController());
  const stopAll = () => acs.forEach((a) => a.abort());
  const timer = setTimeout(stopAll, TIMEOUT_MS);
  o.signal?.addEventListener("abort", stopAll);
  let winner = -1;
  const errors: string[] = [];
  try {
    const runs = tries.map(([provider, call, key], i) => {
      let text = "";
      let firstMs: number | null = null;
      return call({
        line: o.line, recent: o.recent, key: key!, signal: acs[i]!.signal,
        onText: (t) => {
          if (winner >= 0 && winner !== i) return true;
          // A pass ("-") wins nothing: the other model may have a line (2026-12-25: "Hello? No." passed, 11 s of silence).
          if (/[^\s-]/.test(text + t)) {
            if (winner < 0) {
              winner = i;
              acs.forEach((a, k) => k !== i && a.abort());
            }
            firstMs ??= Date.now() - t0;
          }
          text += t;
          // Enough once the first sentence ended or the clause is long enough: the rest is the agent's.
          return /[.!?](?:\s|$)/.test(text) || text.trim().split(/\s+/).length > MAX_WORDS;
        },
      }).then(
        () => (winner === i ? { text: openingClause(text), provider, firstMs, ms: Date.now() - t0 } as TalkerResult : null),
        (e) => {
          if (winner !== i) errors.push(`${provider}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
          return winner === i && text ? ({ text: openingClause(text), provider, firstMs, ms: Date.now() - t0 } as TalkerResult) : null;
        },
      );
    });
    const done = await Promise.all(runs);
    const r = done.find((x) => x);
    if (r) return r;
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", stopAll);
  }
  return { text: "", provider: null, firstMs: null, ms: Date.now() - t0, error: errors.join("; ") || "no text" };
}

/** What the agent is told, in front of his line, when the talker already spoke. */
export const alreadySaidNote = (text: string): string =>
  `[Already said to Carl, out loud, as the opening of YOUR reply (a fast voice spoke it for you while you thought; these are your words, not his): «${text}». Continue straight from it, mid-sentence if it is unfinished: don't repeat, rephrase, affirm or answer it ("Right", "That's right"), don't greet; if it is wrong, correct it in your first words ("Actually, …").]`;

let warmAt = 0;
/** Open the HTTPS connections to both talker APIs now (a call or a page reading a chat aloud opened), so the first opener skips the
 *  handshakes. At most every 20 s; a cheap model lookup, never a generation. */
export async function warmTalker(keys: TalkerKeys): Promise<void> {
  if (Date.now() - warmAt < 20_000) return;
  warmAt = Date.now();
  const get = (url: string, headers: Record<string, string>) => fetch(url, { headers, signal: AbortSignal.timeout(4_000) }).then((r) => r.arrayBuffer()).catch(() => undefined);
  await Promise.all([
    keys.google ? get(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}`, { "x-goog-api-key": keys.google }) : undefined,
    keys.openai ? get(`https://api.openai.com/v1/models/${OPENAI_MODEL}`, { Authorization: `Bearer ${keys.openai}` }) : undefined,
  ]);
}
