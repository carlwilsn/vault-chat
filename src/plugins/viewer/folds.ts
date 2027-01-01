// The folds of the open notebooks (a long output's middle lines, an error's trace: src/NotebookView.tsx), for the agent:
// app/viewer's open state says which there are and which are open, its fold action opens and closes them. What is on
// screen is the state (the browser's own <details>), so Carl's click, the agent and a voice's mark change one thing.

export type Fold = { cell: number; output: number; lines: number; open: boolean };
type Folded = { file: string; root: () => HTMLElement | null };

const norm = (p: string) => p.replace(/\\/g, "/");
const views = new Set<Folded>();
const fns = new Set<() => void>();
/** One opened or closed, whoever did it. */
export function foldsMoved(): void {
  for (const f of [...fns]) f();
}
export function onFoldsMoved(fn: () => void): () => void {
  fns.add(fn);
  return () => void fns.delete(fn);
}

/** A notebook on screen; returns the undo (call it on unmount). */
export function registerFolds(file: string, root: () => HTMLElement | null): () => void {
  const v = { file: norm(file), root };
  views.add(v);
  return () => void views.delete(v);
}

const foldsIn = (v: Folded): { el: HTMLDetailsElement; fold: Fold }[] =>
  [...(v.root()?.querySelectorAll<HTMLDetailsElement>("details[data-output]") ?? [])].map((el) => ({
    el,
    fold: { cell: Number(el.closest("[data-cell]")?.getAttribute("data-cell")), output: Number(el.dataset.output), lines: Number(el.dataset.lines), open: el.hasAttribute("open") },
  }));
const of = (file: string) => [...views].filter((v) => v.file === norm(file));

/** The folds of `file`, in order; null: it is not a notebook on screen. */
export function foldsOf(file: string): Fold[] | null {
  const v = of(file).pop();
  return v ? foldsIn(v).map((x) => x.fold) : null;
}

/** Open or close them: one output's, a cell's, or all. Answers them as they are now. */
export function setFolds(file: string, open: boolean, cell?: number, output?: number): Fold[] {
  const all = foldsOf(file);
  if (!all) throw new Error("only a notebook on screen has folds");
  const named = (f: Fold) => (cell === undefined || f.cell === cell) && (output === undefined || f.output === output);
  if (!all.some(named)) throw new Error(all.length ? `nothing is folded there (folds: ${all.map((f) => `cell ${f.cell} output ${f.output}`).join(", ")})` : "nothing in it is long enough to be folded");
  for (const v of of(file)) for (const x of foldsIn(v)) if (named(x.fold)) x.el.toggleAttribute("open", open);
  foldsMoved();
  return foldsOf(file)!;
}
