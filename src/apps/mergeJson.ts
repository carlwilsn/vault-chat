// A three-way merge of JSON by its parts, for taking back one action on a .json state while keeping what was done since:
// objects by key, lists by item (an item with an `id` is the same item wherever it stands). undefined: both sides changed
// the same value differently.
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const GONE = Symbol("gone");
class Clash extends Error {}

function merge(base: unknown, a: unknown, b: unknown): unknown {
  if (same(a, b) && (a === GONE) === (b === GONE)) return a;
  if (a !== GONE && base !== GONE && same(a, base)) return b;
  if (b !== GONE && base !== GONE && same(b, base)) return a;
  if (isObj(base) && isObj(a) && isObj(b)) {
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const at = (o: Record<string, unknown>) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : GONE);
      const v = at(base) === GONE && at(a) === GONE ? at(b) : at(base) === GONE && at(b) === GONE ? at(a) : merge(at(base), at(a), at(b));
      if (v !== GONE) out[k] = v;
    }
    return out;
  }
  if (Array.isArray(base) && Array.isArray(a) && Array.isArray(b)) {
    const key = (v: unknown) => (isObj(v) && v.id !== undefined ? `id:${String(v.id)}` : `v:${JSON.stringify(v)}`);
    const index = (l: unknown[]) => { const m = new Map<string, unknown>(), n = new Map<string, number>(); for (const v of l) { const k = key(v), c = n.get(k) ?? 0; n.set(k, c + 1); m.set(`${k}#${c}`, v); } return m; };
    const B = index(base), A = index(a), T = index(b), out: unknown[] = [];
    const take = (k: string) => {
      const g = (m: Map<string, unknown>) => (m.has(k) ? m.get(k) : GONE), v = g(B) === GONE ? (g(A) !== GONE ? g(A) : g(T)) : merge(g(B), g(A), g(T));
      if (v !== GONE) out.push(v);
    };
    // b's order for what it has (it is the side being brought back), a's new items after the one they followed.
    const order = [...A.keys()];
    [...T.keys()].forEach((k, i, t) => { if (!order.includes(k)) order.splice(i ? order.indexOf(t[i - 1]!) + 1 : 0, 0, k); });
    order.forEach(take);
    return out;
  }
  throw new Clash();
}
export function mergeJson(base: string, a: string, b: string): string | null {
  try {
    return JSON.stringify(merge(JSON.parse(base), JSON.parse(a), JSON.parse(b)), null, 1) + "\n";
  } catch (e) {
    if (e instanceof Clash || e instanceof SyntaxError) return null;
    throw e;
  }
}
