// Math the voice says: LaTeX → MathML (KaTeX) → English (Speech Rule Engine, ClearSpeak), on expressions from
// Carl's courses (Real Analysis, Physics, IEMS 469). The voice hears the words; the chat keeps the LaTeX.
import { describe, it, expect, beforeAll } from "vitest";
import { latexToSpeech, speakMath, speechReady } from "../speakMath";

beforeAll(async () => {
  expect(await speechReady()).toBe(true);
});

const said = (tex: string) => latexToSpeech(tex);

describe("one formula, ClearSpeak", () => {
  const cases: [string, string][] = [
    // Real Analysis
    [String.raw`|x_m - x_n| < \epsilon`, "the absolute value of x sub m minus x sub n, is less than epsilon"],
    [String.raw`\sum_{k=1}^n \frac{(-1)^k}{k}`, "the sum from k equals 1 to n of negative 1, to the k, all over k"],
    [String.raw`\lim_{n\to\infty} a_n = L`, "the limit as n approaches infinity of a sub n equals L"],
    [String.raw`\liminf_{n\to\infty} a_n`, "the limit inferior as n approaches infinity of a sub n"],
    [String.raw`\sup_{x\in S} f(x)`, "supremum over x in S of f of x"],
    [String.raw`\inf S`, "infimum of S"],
    [String.raw`x_n \to L`, "x sub n goes to L"],
    [String.raw`\forall \epsilon > 0, \exists N \in \mathbb{N}`, "for all epsilon greater than 0, there exists N in the natural numbers"],
    [String.raw`\sqrt{x^2+1}`, "the square root of x squared plus 1"],
    [String.raw`\int_0^1 x^2\,dx`, "the integral from 0 to 1 of x squared d x"],
    [String.raw`a_{n+1} \le a_n`, "a sub n plus 1 is less than or equal to a sub n"],
    [String.raw`\mathbb{R}`, "the real numbers"],
    // Physics
    [String.raw`\Delta U = q V`, "Delta U equals q V"],
    [String.raw`\frac{1}{4\pi\epsilon_0}\frac{q}{r^2}`, "1 over 4 pi epsilon sub 0, times q over r squared"],
    [String.raw`k = \frac{1}{4\pi\varepsilon_0}`, "k equals 1 over 4 pi epsilon sub 0"],
    [String.raw`5\,\mathrm{mV}`, "5 millivolts"],
    [String.raw`3\ \text{C}`, "3 coulombs"],
    [String.raw`2\,\mu\mathrm{C}`, "2 microcoulombs"],
    [String.raw`E = 8.99\times 10^9\,\mathrm{N\,m^2/C^2}`, "E equals 8.99 times 10 to the ninth power Newtons square meters divided by coulombs to the second power"],
    [String.raw`\vec{F} = m\vec{a}`, "vector F equals m vector a"],
    [String.raw`\begin{pmatrix}1&2\\3&4\end{pmatrix}`, "the 2 by 2 matrix Row 1: 1 2 Row 2: 3 4"],
    // IEMS 469
    [String.raw`V^*(s) = \max_a \sum_{s'} P(s'|s,a)[R + \gamma V^*(s')]`, "V star of s equals max over a of the sum over s prime of P of s prime given s, a, times the quantity R plus gamma V star of s prime"],
    [String.raw`Q(s,a)`, "Q of s, a"],
    [String.raw`\gamma`, "gamma"],
    [String.raw`\pi^*(s) = \arg\max_a Q^*(s,a)`, "pi star of s equals the arg max over a of Q star of s, a"],
    [String.raw`\mathbb{E}[G_t \mid S_t = s]`, "the expected value of G sub t given S sub t equals s"],
    [String.raw`\log_2 n`, "the log base 2 of n"],
    // As said to a listener (server/mathAloud.ts)
    [String.raw`\forall \epsilon > 0 \; \exists \delta > 0`, "for all epsilon greater than 0, there exists delta greater than 0"],
    [String.raw`0 < |x - a| < \delta \implies |f(x) - L| < \epsilon`, "0 is less than the absolute value of x minus a, which is less than delta, implies the absolute value of f of x minus L, is less than epsilon"],
    [String.raw`\lim_{h \to 0} \frac{f(x+h) - f(x)}{h}`, "the limit as h approaches 0 of f of x plus h, minus f of x, all over h"],
    [String.raw`\delta = \min\left(1, \frac{\epsilon}{5}\right)`, "delta equals the minimum of 1 and epsilon over 5"],
    [String.raw`f'(x) = \frac{1}{2\sqrt{x}}`, "f prime of x equals 1 over the quantity 2 times the square root of x"],
    [String.raw`\int_0^\infty e^{-x}\,dx = 1`, "the integral from 0 to infinity of e to the negative x d x equals 1"],
    [String.raw`y \sim \text{Gamma}(a+n, b)`, "Y is distributed as the Gamma of a plus n, b"],
  ];
  for (const [tex, words] of cases) it(tex, () => expect(said(tex)).toBe(words));
});

describe("math in a text: delimited, bare and plain-text, everything else as it was", () => {
  it("inline $…$ and display $$…$$ become words; prose stays", () => {
    expect(speakMath(String.raw`Cauchy: for every $\epsilon > 0$ there is $N$ with $|x_m - x_n| < \epsilon$ for $m, n > N$.`)).toBe(
      "Cauchy: for every epsilon greater than 0 there is N with the absolute value of x sub m minus x sub n, is less than epsilon for m, n is greater than N.",
    );
    expect(speakMath(String.raw`The answer is \(x = 2\) and \[y^2 = 4.\]`)).toBe("The answer is x equals 2 and Y squared equals 4.");
  });

  it("bare LaTeX in prose", () => {
    expect(speakMath(String.raw`Use \frac{1}{4\pi\epsilon_0}\frac{q}{r^2} for the field.`)).toBe(
      "Use 1 over 4 pi epsilon sub 0, times q over r squared for the field.",
    );
    expect(speakMath(String.raw`with discount \gamma = 0.9.`)).toBe("with discount gamma equals 0.9.");
  });

  it("plain-text math without $: x^2, a_n, symbols, f(x)", () => {
    expect(speakMath("So x^2 + y^2 = 1 and a_n converges.")).toBe("So x squared plus Y squared equals 1 and a sub n converges.");
    expect(speakMath("Then ΔU = qV, and ε → 0.")).toBe("Then Delta U equals q V, and epsilon goes to 0.");
    expect(speakMath("Q(s,a) is the action value, and x_n -> L.")).toBe("Q of s, a is the action value, and x sub n goes to L.");
  });

  it("units after a number: 5 mV, 3 C, 2.5 kΩ", () => {
    expect(speakMath("The potential drops by 5 mV and the charge is 3 C.")).toBe("The potential drops by 5 millivolts and the charge is 3 coulombs.");
    expect(speakMath("A 2.5 kΩ resistor.")).toBe("A 2.5 kilohms resistor.");
  });

  it("leaves money, paths, links and plain talk alone", () => {
    for (const t of [
      "It costs $5 and $10 today.",
      "I'll check notes/week_3.md and http://x.com/a_b then.",
      "Is 2(b) the one from Tuesday? Yes, part a is done.",
      "I wrote file(s) to the inbox.",
      "Saved week_3.md; the setting is `max_len` and voice_id is set.",
      'Replaced "We use a detector that..." → "We use YOLOv8..."',
    ])
      expect(speakMath(t)).toBe(t);
  });

  it("never a backslash, a brace or a dollar aloud, even for LaTeX KaTeX can't parse", () => {
    const out = speakMath(String.raw`Try $\foo{x}^2 + \frac{a}{b}$ now.`);
    expect(out).not.toMatch(/[\\{}$]/);
    expect(out).toContain("a over b");
  });
});

describe("times of day stay times", () => {
  beforeAll(async () => {
    await speechReady();
  });
  it("2pm and 9am are not picometres or attometres", () => {
    expect(speakMath("Psych 221 at 2pm")).toBe("Psych 221 at 2pm");
    expect(speakMath("office hours 9am to 11am")).toBe("office hours 9am to 11am");
    expect(speakMath("5 mV")).toContain("millivolt");
  });
});

describe("asymptotic notation (the roleplay: 'O(V+E)' was read 'O times open paren V plus E close paren')", () => {
  it("big O, Theta, Omega, in prose and in LaTeX", async () => {
    const { toSpeech } = await import("../speakable");
    const say = (t: string) => toSpeech(t);
    expect(say("Everything is O(V+E), so the whole test is linear.")).toBe("Everything is big O of V plus E, so the whole test is linear.");
    expect(say("Bellman-Ford is O(V·E).")).toMatch(/^Bellman-Ford is big O of V (times|dot) E\.$/);
    expect(say("Runtime is O((V+E) log V) with a heap.")).toBe("Runtime is big O of V plus E log V with a heap.");
    expect(say("Dijkstra with a binary heap runs in O((V + E) log V), and Bellman-Ford in O(VE).")).toBe("Dijkstra with a binary heap runs in big O of V plus E log V, and Bellman-Ford in big O of V E.");
    expect(say(String.raw`It's $O(n \log n)$ and $\Theta(n^2)$ worst case.`)).toMatch(/big O of n log n.*big Theta of n squared/);
    expect(say(String.raw`Use $\mathcal{O}(m + n \log n)$; the lower bound is $\Omega(n)$.`)).toMatch(/big O of m plus n log n.*big Omega of n/);
    for (const t of ["Everything is O(V+E).", "Runtime is O((V+E) log V).", String.raw`$\mathcal{O}(m + n \log n)$`]) expect(say(t)).not.toMatch(/times open paren|l o g/);
    // A function applied to x is still read as before.
    expect(latexToSpeech("f(x) = x + 1")).toContain("f of x");
  });
});

it("a name with a symbol in it is a word, not a subtraction", () => {
  for (const t of ["turned into 6β-hydroxycortisol by", "TGF-β1 and β-blockers", "the (5α-reductase) step"]) expect(speakMath(t)).toBe(t);
  expect(speakMath("x_1 - 2α")).toBe("x sub 1 minus 2 alpha");
});
