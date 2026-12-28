// The words of one dictation, or of one message on a call, on their way into the text: heard (grey at the place), cleaned
// a sentence at a time (server/dictation.ts cleanDictation), put in the text. In order, and none lost: a cleaning that
// fails or is late leaves the words as heard.
import type { Around } from "./around";
import { answerWithin } from "./diary";
import { askBox } from "./askBox";
import { correction, turnOnly, type Target } from "./target";

/** The box gives up on a cleaning at 2 s; past this the box itself is not answering. */
const CLEAN_MS = 2300;
/** A sentence longer than this is not sent again for the next one's cleaning. */
const BEFORE_MAX = 600;

const cleanAtBox = (before: string, heard: string, at?: Around): Promise<string> =>
  answerWithin(() => askBox("clean", { before, heard, at }).then((r) => String(r.text ?? "")), CLEAN_MS);

export type PassageOn = {
  /** The first grey word is drawn. */
  shown?(): void;
  /** A sentence was cleaned (`text`; null: it stays as heard). */
  cleaned?(c: { before: string; heard: string; text: string | null }): void;
  clean?: typeof cleanAtBox;
};

const words = (s: string) => s.split(/\s+/).filter(Boolean);

export class Passage {
  /** Sentences heard and not in the text yet, oldest first, and the one being said. */
  private heard: string[] = [];
  private saying = "";
  /** The last of `heard` is only the start of a correction ("No, wait."): it is cleaned with what comes next. */
  private turning = false;
  private cleaning: Promise<void>;
  private target: Target | null = null;
  private dead = false;
  private ending = false;
  /** He deleted the grey words while still saying the sentence: this many of its words stay out. */
  private gone = 0;
  /** From then on nothing is waited for longer than this (the message is on its way). */
  private hurry: Promise<null> | null = null;
  sentences = 0;

  constructor(
    before: Promise<unknown>,
    open: (dropped: () => void) => Target | Promise<Target>,
    private readonly on: PassageOn = {},
  ) {
    this.cleaning = before.then(async () => {
      if (this.dead) return;
      this.target = await open(() => {
        this.gone = words(this.saying).length + this.gone;
        this.heard = [];
        this.saying = "";
        this.turning = false;
      });
      this.draw();
    });
  }

  /** Nothing heard is waiting. */
  get empty(): boolean {
    return !this.heard.length && !this.saying;
  }

  private kept(t: string): string {
    return this.gone ? words(t).slice(this.gone).join(" ") : t;
  }

  partial(text: string): void {
    this.saying = this.kept(text);
    this.draw();
  }

  sentence(text: string): void {
    const t = this.kept(text);
    this.gone = 0;
    this.saying = "";
    if (t) this.take(t);
    else this.draw();
  }

  /** What was being said when the stream ended without its last word on it. */
  keepSaying(): void {
    const t = this.saying;
    this.saying = "";
    this.gone = 0;
    if (t) this.take(t);
  }

  draw(): void {
    const all = [...this.heard, this.saying].filter(Boolean).join(" ");
    this.target?.grey(all);
    if (all && this.target) this.on.shown?.();
  }

  private take(sentence: string): void {
    this.sentences++;
    if (this.turning) sentence = `${this.heard.pop()} ${sentence}`;
    this.heard.push(sentence);
    this.draw();
    this.turning = !this.ending && turnOnly(sentence);
    if (!this.turning) this.clean(sentence);
  }

  private clean(sentence: string): void {
    this.cleaning = this.cleaning.then(() => this.settle(sentence));
  }

  private async settle(sentence: string): Promise<void> {
    const t = this.target;
    if (this.dead || !t || this.heard[0] !== sentence) return;
    // A sentence he has edited is sent as it was dictated: what he typed stays here.
    const at = t.around?.();
    // Code, or the inside of a formula: the answer is typed as it is, line breaks and all.
    const exact = !!at && at.kind !== "prose";
    const prev = t.last() ?? (exact ? null : t.edited());
    // One that was joined to the sentence before it begins with the comma: the cleaner would leave that out, and with it
    // the space ("codeI'm").
    const joint = exact ? "" : /^[\s,.;:!?…]*/.exec(prev ?? "")![0];
    const before = prev && prev.length <= BEFORE_MAX ? prev.slice(joint.length) : "";
    // Not cleaned (slow, refused, no key): the words as heard.
    const asked = (this.on.clean ?? cleanAtBox)(before, sentence, at && before && at.left.endsWith(before) ? { ...at, left: at.left.slice(0, -before.length) } : at).catch(() => null);
    const text = await (this.hurry ? Promise.race([asked, this.hurry]) : Promise.race([asked, this.hurried.then(() => this.hurry!)]));
    await t.ready?.();
    if (this.dead || this.heard[0] !== sentence) return;
    this.on.cleaned?.({ before, heard: sentence, text });
    this.heard.shift();
    const rest = exact ? (text?.startsWith(before) ? text.slice(before.length) : null) : before && text !== null ? after(text, before) : text;
    if (text === null) t.put(sentence);
    else if (exact) {
      if (rest !== null) rest && t.put(rest, true);
      else if (t.last() === prev) t.replaceLast(text);
      else t.put(sentence);
    }
    else if (rest !== null) rest && t.put(rest);
    // The correction reaches into the sentence before, unless he has edited that one.
    else if (t.last() === prev) t.replaceLast(joint + text);
    else {
      // He has edited it: only the words the correction replaces change, when they still stand there as dictated.
      const c = t.edited() === prev ? correction(before, text) : null;
      if (c && t.fixEdited(c.was, c.now)) c.rest && t.put(c.rest);
      else t.put(sentence);
    }
    this.draw();
  }

  private rush!: () => void;
  private readonly hurried = new Promise<void>((r) => (this.rush = r));

  /** Nothing more is said into it: resolves when all of it is in the text. `within`: what is not cleaned by then goes in
   *  as heard. */
  async finish(within?: number): Promise<void> {
    this.ending = true;
    this.keepSaying();
    if (within !== undefined) {
      this.hurry = new Promise((r) => setTimeout(() => r(null), within));
      this.rush();
    }
    if (this.turning) this.clean(this.heard[this.heard.length - 1]!);
    this.turning = false;
    await this.cleaning;
    this.close();
  }

  /** Nothing more goes in. */
  close(): void {
    if (this.dead) return;
    this.dead = true;
    this.target?.close();
  }
}

/** What `text` adds after `before`, or null when it changed `before`. */
export function after(text: string, before: string): string | null {
  if (!text.startsWith(before)) return null;
  const rest = text.slice(before.length);
  return /^[\p{L}\p{N}]/u.test(rest) && /[\p{L}\p{N}]$/u.test(before) ? null : rest.trim();
}
