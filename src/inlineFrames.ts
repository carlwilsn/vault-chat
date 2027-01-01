// What the chat shows inline besides its rows' text: the inline vault pages (src/InlineHtmlFrame.tsx) and images
// (src/plugins/chat-rows/rows.tsx ChatImage). Each registers
// what it shows and its own controls while drawn, so app/chat-rows' inline state reads them and its inline action runs
// what its buttons do (report 28: they were the frames' own state). A change (it was resized, made larger) tells the
// offers' watch.
export type InlineFrame = {
  id: string;
  kind: "html" | "image";
  state(): Record<string, unknown>;
  act: Record<string, (a: Record<string, unknown>) => unknown>;
};
const frames = new Map<string, InlineFrame>();
const fns = new Set<() => void>();

export function registerInlineFrame(f: InlineFrame): () => void {
  frames.set(f.id, f);
  inlineChanged();
  return () => {
    if (frames.get(f.id) === f) frames.delete(f.id);
    inlineChanged();
  };
}
export function inlineChanged(): void {
  for (const f of [...fns]) f();
}
export function onInlineChanged(fn: () => void): () => void {
  fns.add(fn);
  return () => void fns.delete(fn);
}
export const inlineFramesNow = () => [...frames.values()].map((f) => ({ id: f.id, kind: f.kind, ...f.state() }));
export function inlineAct(id: string, action: string, a: Record<string, unknown> = {}): unknown {
  const all = [...frames.values()];
  const f = frames.get(id) ?? (id ? undefined : all.filter((x) => action in x.act).pop() ?? all[all.length - 1]);
  if (!f) throw new Error(`no inline page or image "${id}" in the chat (inline: ${all.map((x) => x.id).join(", ") || "none"})`);
  const run = f.act[action];
  if (!run) throw new Error(`an inline ${f.kind === "html" ? "vault page" : "image"} has no ${action} (it has: ${Object.keys(f.act).join(", ")})`);
  return run(a);
}
