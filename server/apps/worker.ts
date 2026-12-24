// One app's actions, run on the box: started by host.ts inside bubblewrap with no network, no files but Node's own and
// this one, no environment, a memory limit from the kernel. It gets the app's script and then one line of JSON per
// run, and answers with one line. The script itself runs in a bare context: no require, no process, no timers.
// (Text, not a module: the server is one file, so host.ts writes this out beside its state for the sandbox to read.)
export const WORKER = String.raw`import { createInterface } from "node:readline";
import vm from "node:vm";

const say = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const calls = new Map();
let seq = 0, box = null;
const plain = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

for await (const line of createInterface({ input: process.stdin })) {
  let m;
  try { m = JSON.parse(line); } catch { continue; }
  if (m.op === "load") {
    try {
      const c = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
      // What pages and Node both have and an action may want; nothing that reaches out.
      vm.runInContext(m.kernel + ";globalThis.K=vcAppKernel();globalThis.actions=function(o){K.define(o);};", c);
      c.TextEncoder = TextEncoder; c.TextDecoder = TextDecoder; c.structuredClone = structuredClone;
      vm.runInContext(m.code, c, { filename: m.name, timeout: 3000 });
      box = c.K;
      say({ id: m.id, ok: true, actions: plain(box.describe()) });
    } catch (e) { say({ id: m.id, ok: false, error: String(e?.message ?? e) }); }
  } else if (m.op === "answer") {
    const w = calls.get(m.call);
    calls.delete(m.call);
    if (w) m.ok ? w[0](m.value) : w[1](new Error(m.error));
  } else if (m.op === "run") {
    // (not awaited here: its questions to other apps are answered on this same loop)
    // In the caller's time zone: "2 pm" is where Carl is, not where the box is.
    if (m.ctx.tz && process.env.TZ !== m.ctx.tz) process.env.TZ = m.ctx.tz;
    Promise.resolve().then(() => box.run(m.name, m.args, m.kind, m.text, {
      ...m.ctx,
      use: (app, action, args, change) => {
        const p = new Promise((ok, no) => { calls.set(++seq, [ok, no]); say({ id: m.id, call: seq, app: String(app), action: String(action), args: plain(args), change }); });
        p.catch(() => {});
        return p;
      },
    })).then((o) => say({ id: m.id, ok: true, result: plain(o.result), ...(o.text !== undefined ? { text: o.text, from: o.from } : {}) }), (e) => say({ id: m.id, ok: false, error: String(e?.message ?? e) }));
  }
}
`;
