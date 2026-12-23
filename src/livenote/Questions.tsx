// Draws what questions.ts reads: a question where it stands in the note, and the parts that wait for its answer.
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { onFileChanged } from "../changedFiles";
import { markdownHtml } from "../mdHtml";
import { answersFile, judge, opens, parseAsk, readAnswers, type Answers, type Told } from "./questions";

class Book {
  all: Answers = {};
  ready = false;
  private subs = new Set<() => void>();
  private off: () => void;
  private last: Promise<unknown> = Promise.resolve();
  constructor(readonly path: string) { this.off = onFileChanged(path, () => void this.load()); void this.load(); }
  subscribe = (f: () => void) => (this.subs.add(f), () => void this.subs.delete(f));
  get = () => this.all;
  close() { this.off(); }
  private tell() { for (const f of [...this.subs]) f(); }
  private read = async (): Promise<Answers | null> => readAnswers(await invoke<string>("read_text_file", { path: this.path }).catch(() => ""));
  private async load() { const a = await this.read(), first = !this.ready; this.ready = true; if (first || (a && JSON.stringify(a) !== JSON.stringify(this.all))) this.all = { ...(a ?? this.all) }; this.tell(); }
  /** One change at a time, on the file as it is then: a page of the note writes to it too. Null takes an answer out. */
  put(id: string, t: Told | null): Promise<void> {
    const next = this.last.then(async () => {
      const now = await this.read();
      if (!now) throw new Error("The answers file is not readable JSON just now: put it right first.");
      const all = { ...now };
      if (t) all[id] = t; else delete all[id];
      await invoke("write_text_file", { path: this.path, contents: `${JSON.stringify(all, null, 2)}\n` });
      this.all = all;
      this.tell();
    });
    this.last = next.catch(() => {});
    return next;
  }
}
const books = new Map<string, { b: Book; n: number }>();
function hold(path: string): Book { const e = books.get(path) ?? { b: new Book(path), n: 0 }; e.n++; books.set(path, e); return e.b; }
function release(path: string) { const e = books.get(path); if (e && !--e.n) setTimeout(() => { if (!e.n && books.get(path) === e) (e.b.close(), books.delete(path)); }, 5000); }

const BookContext = createContext<Book | null>(null);
/** Around a note's reading view: holds its answers while it shows. A note with no question has none. */
export function NoteAnswers({ file, content, children }: { file: string; content: string; children: ReactNode }) {
  const path = useMemo(() => (/^[ \t]*(?:`{3,}|~{3,})ask\s+\S/m.test(content) || /<!--\s*open after /.test(content) ? answersFile(file, content) : ""), [file, content]);
  const [book, set] = useState<Book | null>(null);
  useEffect(() => { if (!path) return set(null); set(hold(path)); return () => release(path); }, [path]);
  return <BookContext.Provider value={book?.path === path ? book : null}>{children}</BookContext.Provider>;
}
const NONE: Answers = {};
const useAnswers = (b: Book | null) => useSyncExternalStore(b?.subscribe ?? (() => () => {}), b?.get ?? (() => NONE));

/** A part that waits. What a wrong answer opens can be opened after a right one too, by one quiet line. */
export function Waits({ when, children }: { when: string; children?: ReactNode }) {
  const b = useContext(BookContext), a = useAnswers(b), [asked, ask] = useState(false);
  if (opens(when, a) || asked) return <div className="ln-opened">{children}</div>;
  if (/:wrong/.test(when) && opens(when.replace(/:wrong/g, ""), a)) return <button type="button" className="ln-quiet not-prose" data-offer="app/viewer.openPart" onClick={() => ask(true)}>Show the explanation anyway</button>;
  return null;
}

const Words = ({ text, inline }: { text: string; inline?: boolean }) => {
  const html = useMemo(() => { const h = markdownHtml(text, "note").trim(); return inline ? h.replace(/^<p[^>]*>([\s\S]*)<\/p>$/, "$1") : h; }, [text, inline]);
  return inline ? <span dangerouslySetInnerHTML={{ __html: html }} /> : <div dangerouslySetInnerHTML={{ __html: html }} />;
};
const stamp = () => { const d = new Date(), z = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; };

export function Question({ id, body }: { id: string; body: string }) {
  const b = useContext(BookContext), told = useAnswers(b)[id], q = useMemo(() => parseAsk(id, body), [id, body]);
  const [said, setSaid] = useState(""), [note, setNote] = useState(""), [tries, setTries] = useState<string[]>([]), [mine, setMine] = useState(false);
  const keep = (t: Told | null) => void b?.put(id, t).then(() => setNote(""), (e) => setNote(String((e as Error).message ?? e)));
  const base = { idea: q.idea || undefined, asked: q.text.replace(/\s+/g, " ").slice(0, 300), at: stamp() };
  const send = (v: string) => {
    const r = judge(q, v);
    if ("unread" in r) return setNote(r.unread);
    if (q.kind === "line") return setNote(""), setMine(true);
    if (r.right) return keep({ ...base, shown: tries.length === 0, answer: v, ...(tries.length ? { tries } : {}) });
    const all = [...tries, v];
    if (q.kind === "pick" || all.length > 1) return keep({ ...base, shown: false, answer: v, ...(tries.length ? { tries } : {}) });
    setTries(all);
    setNote(r.say || "Not that.");
  };
  const again = () => { setSaid(""); setTries([]); setMine(false); keep(null); };
  if (!b?.ready) return <div className="ln-ask-box not-prose" />;
  const over = told ? judge(q, told.answer) : null, good = told?.shown || (over && "right" in over && over.right);
  const rightOne = q.kind === "pick" ? q.options.find((o) => o.right) : null;
  return (
    <div className="ln-ask-box" data-ask={id} data-state={told ? (told.shown ? "right" : "wrong") : "open"}>
      <Words text={q.text} />
      {q.kind === "pick" ? (
        <div className="ln-ask-picks not-prose">
          {q.options.map((o) => <button key={o.text} type="button" disabled={!!told} data-offer="app/viewer.answer" data-mine={told?.answer === o.text || undefined} data-is={told && o.right ? "" : undefined} onClick={() => send(o.text)}><Words inline text={o.text} /></button>)}
        </div>
      ) : told || mine ? (
        <p className="ln-ask-said"><span>You said</span> {told ? [...(told.tries ?? []), told.answer].join(", then ") : said}</p>
      ) : (
        <form className="ln-ask-form not-prose" onSubmit={(e) => { e.preventDefault(); send(said); }}>
          {q.kind === "line" ? <textarea rows={2} value={said} aria-label="Your answer" onChange={(e) => setSaid(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(said); } }} />
            : <input value={said} aria-label="Your answer" autoComplete="off" spellCheck={false} data-kind={q.kind} onChange={(e) => setSaid(e.target.value)} />}
          <button type="submit" data-offer="app/viewer.answer">Answer</button>
          <button type="button" className="ln-quiet" data-offer="app/viewer.answer" onClick={() => keep({ ...base, shown: false, answer: "I don't know yet" })}>I don't know yet</button>
        </form>
      )}
      {note && <div className="ln-ask-tell"><Words text={note} /></div>}
      {mine && !told && (
        <div className="ln-ask-tell">
          <Words text={q.is} />
          <p className="ln-ask-mark not-prose"><button type="button" data-offer="app/viewer.answer" onClick={() => keep({ ...base, shown: true, answer: said, by: "him" })}>Mine says this</button><button type="button" data-offer="app/viewer.answer" onClick={() => keep({ ...base, shown: false, answer: said, by: "him" })}>Mine missed it</button></p>
        </div>
      )}
      {told && (
        <div className="ln-ask-tell">
          {q.kind === "line" ? <Words text={q.is} /> : <Words text={over && "say" in over ? over.say || q.other : q.other} />}
          {!good && q.kind !== "line" && q.kind !== "pick" && <p className="ln-ask-is"><Words inline text={q.kind === "formula" ? `It is \`${q.is}\`.` : `It is ${q.is.replace(/\s*\+-.*/, "")}.`} /></p>}
          {!good && rightOne && <Words text={rightOne.say} />}
          <button type="button" className="ln-quiet not-prose" data-offer="app/viewer.answer" onClick={again}>Ask me again</button>
        </div>
      )}
    </div>
  );
}
