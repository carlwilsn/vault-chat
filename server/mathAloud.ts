// A formula in ClearSpeak's words as a person says it to someone who hears it once (server/speakMath.ts): no "open paren"
// or "fraction with numerator"; a comma, a pause, where the eye would see a bracket end. It takes ClearSpeak with its ends
// said ("end fraction", "end root", "end absolute value"), so what stands in what is sure.

type Kind = "fraction" | "absolute value" | "root" | "group";
type Node = string | { kind: Kind; name: string; parts: Node[][] };

const PART = /the fraction with numerator|and denominator|end fraction|the absolute value of|end absolute value|the (?:\S+ )?root of|end root|open (?:paren|bracket)|close (?:paren|bracket)/g;

function parse(t: string): Node[] {
  const top: Node[] = [];
  const stack: { node: Exclude<Node, string>; into: Node[] }[] = [];
  let into = top;
  let at = 0;
  const text = (s: string) => s.trim() && into.push(s.trim());
  const shut = (kind: Kind) => {
    // An end whose start is missing changes nothing.
    if (!stack.some((s) => s.node.kind === kind)) return;
    while (stack.length) {
      const s = stack.pop()!;
      into = s.into;
      if (s.node.kind === kind) return;
    }
  };
  for (const m of t.matchAll(PART)) {
    text(t.slice(at, m.index));
    at = m.index + m[0].length;
    const w = m[0];
    if (w === "and denominator") {
      const s = stack.at(-1);
      if (s?.node.kind === "fraction") s.node.parts.push((into = []));
    } else if (/^(end|close)/.test(w)) shut(w === "end fraction" ? "fraction" : w === "end root" ? "root" : w === "end absolute value" ? "absolute value" : "group");
    else {
      const kind: Kind = /fraction/.test(w) ? "fraction" : /absolute/.test(w) ? "absolute value" : /root/.test(w) ? "root" : "group";
      const node = { kind, name: w, parts: [[]] as Node[][] };
      into.push(node);
      stack.push({ node, into });
      into = node.parts[0]!;
    }
  }
  text(t.slice(at));
  return top;
}

const SUM = /\b(plus|minus|equals|than|given|sum|integral|limit|over the)\b|,/;
const GREEK = "alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lamda|mu|nu|xi|pi|rho|sigma|tau|phi|chi|psi|omega";
/** A factor ends here: what comes next multiplies it. */
const FACTOR = new RegExp(`(?:^|\\s)(?:[\\d.]+|[A-Za-z]|${GREEK}|squared|cubed|hat|bar|prime|star|factorial|power),?$`, "i");

function say(nodes: Node[]): string {
  let out = "";
  const add = (s: string) => void (out = out ? `${out} ${s}` : s);
  nodes.forEach((n, i) => {
    if (typeof n === "string") return add(n);
    const next = typeof nodes[i + 1] === "string" ? String(nodes[i + 1]) : "";
    const times = FACTOR.test(out) ? "times " : "";
    if (n.kind === "fraction") {
      const [a, b] = [say(n.parts[0]!), say(n.parts[1] ?? [])];
      return add(`${times}${SUM.test(a) ? `${a}, all` : a} over ${SUM.test(b) ? `the quantity ${b}` : b},`);
    }
    const inner = say(n.parts[0]!);
    if (n.kind !== "group") return add(`${times}${n.name} ${inner}${SUM.test(inner) || n.kind === "root" ? "," : ""}`);
    const of = /\bof$/.test(out);
    // (s, a) behind a fraction: what it is taken at.
    if (/times$/.test(out) && / comma /.test(inner) && !/\b(plus|minus|equals)\b/.test(inner)) return void (out = out.replace(/\s*times$/, ` at ${inner},`));
    if (of || !SUM.test(inner)) return add(/^(to the|raised|squared|cubed)/.test(next) ? `${inner},` : of && !SUM.test(inner) ? inner : `${inner},`);
    if (new RegExp(`(?:^|\\s)(?:[A-Z][a-z]+)$`).test(out) && !/times$/.test(out)) return add(`of ${inner},`);
    return add(`${times}the quantity ${inner},`);
  });
  return out;
}

const REL = /\b(is (?:less|greater) than(?: or equal to)?|equals|is (?:approximately|not) equal to)\b/g;

/** "0 is less than x is less than 1": the second is "which is less than". */
function chain(t: string): string {
  return t
    .split(/( implies | if and only if | such that | there exists |,? comma |; )/)
    .map((part) => {
      let n = 0;
      let unequal = false;
      return part.replace(REL, (r) => {
        const again = n++ > 0 && (unequal || r !== "equals");
        unequal ||= r !== "equals";
        return again ? `, which ${r}` : r;
      });
    })
    .join("");
}

/** "epsilon is greater than 0" behind "for every", "there is", "choose": "epsilon greater than 0". */
export const bound = (t: string): string => t.replace(/^((?:\S+(?: comma |, ))*\S+(?: sub \S+)?) is (?=(?:less|greater) than|in\b)/, "$1 ");

/** ClearSpeak (its ends said) as it is said to a listener. `tex`: the formula, for what ClearSpeak does not tell apart. */
export function mathAloud(clear: string, tex: string): string {
  let t = clear
    .replace(/\b(?:long )?left right double arrow\b/g, "if and only if")
    .replace(/\b(?:long )?right double arrow\b/g, "implies")
    .replace(/\b(?:long )?left arrow\b/g, "becomes")
    .replace(/\bpartial differential\b/g, "partial")
    .replace(/\benclosed with box /g, "")
    .replace(/ raised to the ((?:(?!raised|power).)+?) power\b/g, (_, p: string) => ` to the ${p}${/\b(plus|minus|over|times)\b/.test(p) ? "," : ""}`)
    .replace(/ to the (\S+)-th power\b/g, " to the $1");
  if (/\\nabla/.test(tex)) t = t.replace(/\bnabla times\b/g, /\\nabla\s*\\times/.test(tex) ? "del cross" : "del dot").replace(/\bnabla\b/g, "del");
  if (/\\sim\b/.test(tex)) t = t.replace(/ tilde (?=\S)/g, " is distributed as ");
  // (Before the brackets go: a group's own commas and relations stay in it.)
  t = say(parse(t));
  t = t.replace(/\b(for all|for every|there exists) (.+?) is (?=(?:less|greater) than|in\b)/g, "$1 $2 ").replace(/(\b(?:for all|for every) .+?)(?:,? comma|,)? (?=there exists)/g, "$1, ");
  t = t.replace(new RegExp(`(\\b(?:\\d+|${GREEK})) (?=the (?:sum|integral|product|limit)\\b)`, "g"), "$1 times ").replace(/,? (?=implies\b|if and only if\b)/g, ", ");
  t = chain(t).replace(/\bmin of (.+?),? comma ([^,]+)/g, "the minimum of $1 and $2").replace(/\bmax of (.+?),? comma ([^,]+)/g, "the maximum of $1 and $2");
  return t
    .replace(/,? comma\b/g, ",")
    // How the voice says these right: rho was spelled out, a small y was read as a Spanish word.
    .replace(/\brho\b/g, "roe")
    .replace(/\by\b/g, "Y")
    .replace(/\s+/g, " ")
    .replace(/(?:\s*,)+/g, ",")
    .replace(/\bof,/g, "of")
    .replace(/,(?=\s*(?:[.;:!?]|$))/g, "")
    // No pause where the words carry it.
    .replace(/, (?=(?:squared|cubed)\b)/g, " ")
    .trim();
}
