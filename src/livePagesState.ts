// What the live pages (src/liveBridge.ts) are doing that is not their own vc.state: a capability prompt waiting for
// Carl (what the page asks for, and its Allow / Not now), a page recording from the mic (and its Stop), what it is
// saying aloud (vc.speak, and its stop), the chats it follows (vc.chat), requests a
// page has in flight to the box (vc.ask, vc.fetch), the last sound it played. app/viewer's pages state reads them and
// its grant / stopMic actions do what those buttons do. A change tells the offers' watch.
type Prompt = { caps: string[]; answer: (ok: boolean) => void };
type Activity = { mic: (() => void) | null; requests: number; played: string | null; speaking: { text: string; since: string; stop: () => void } | null; following: Map<number, string> };
const prompts = new Map<string, Prompt>();
const acts = new Map<string, Activity>();
const fns = new Set<() => void>();
const changed = () => {
  for (const f of [...fns]) f();
};
const actOf = (page: string) => {
  let a = acts.get(page);
  if (!a) acts.set(page, (a = { mic: null, requests: 0, played: null, speaking: null, following: new Map() }));
  return a;
};

export function notePrompt(page: string, caps: string[], answer: (ok: boolean) => void): () => void {
  const p = { caps, answer };
  prompts.set(page, p);
  changed();
  return () => {
    if (prompts.get(page) === p) prompts.delete(page);
    changed();
  };
}
export function noteMic(page: string, stop: (() => void) | null): void {
  actOf(page).mic = stop;
  changed();
}
export function noteRequests(page: string, delta: number): void {
  const a = actOf(page);
  a.requests = Math.max(0, a.requests + delta);
  changed();
}
export function notePlayed(page: string, what: string): void {
  actOf(page).played = `${what.slice(0, 200)} at ${new Date().toISOString()}`;
  changed();
}
/** vc.speak: what the page is saying now (null: quiet), and how to stop it (the app's own Stop). */
export function noteSpeaking(page: string, text: string | null, stop?: () => void): void {
  actOf(page).speaking = text !== null && stop ? { text: text.slice(0, 300), since: new Date().toISOString(), stop } : null;
  changed();
}
/** vc.chat.subscribe: a page follows a chat (sub id → the chat, "active" for whichever is open); null chat: it stopped. */
export function noteFollowing(page: string, sub: number, chat: string | null): void {
  const f = actOf(page).following;
  if (chat === null) f.delete(sub);
  else f.set(sub, chat);
  changed();
}
/** Stop what a page is saying (as vc.speak.stop does); false when it is quiet. */
export function stopPageSpeaking(page: string): boolean {
  const s = acts.get(page)?.speaking;
  if (!s) return false;
  s.stop();
  return true;
}
export function onLivePagesChanged(fn: () => void): () => void {
  fns.add(fn);
  return () => void fns.delete(fn);
}
export function livePagesNow() {
  const pages = new Set([...prompts.keys(), ...acts.keys()]);
  return [...pages].map((page) => {
    const p = prompts.get(page);
    const a = acts.get(page);
    return { page, ...(p ? { asking: p.caps } : {}), recording: !!a?.mic, requests: a?.requests ?? 0, ...(a?.played ? { played: a.played } : {}), ...(a?.speaking ? { speaking: { text: a.speaking.text, since: a.speaking.since } } : {}), ...(a?.following.size ? { following: [...new Set(a.following.values())] } : {}) };
  });
}
/** The prompt's Allow (true) or Not now (false), as its buttons. */
export function answerPrompt(page: string, ok: boolean): boolean {
  const p = prompts.get(page);
  if (!p) return false;
  p.answer(ok);
  return true;
}
/** The recording badge's Stop. */
export function stopPageMic(page: string): boolean {
  const s = acts.get(page)?.mic;
  if (!s) return false;
  s();
  return true;
}
