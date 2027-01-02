// Turns the box sends the agent itself (a restart's resume, a usage-limit or
// failed-reply retry, a wake, a job's or a worker's end): never Carl's words.
// Each carries its kind on the native user entry (vcRequest {via, shown},
// server/engine/piFeed.ts) and the chat draws it as one quiet line
// (view.ts engineLine); the agent still gets the full text.
//
// Entries written before that carried nothing: `boxInputOf` knows them by the
// box's own fixed texts (defined here, used by server/engine/engine.ts, so the
// two cannot drift) and gives the line they should show.

export const RESUME_TEXT =
  "The box restarted (or the engine stopped) while your last turn was running, so any command it was running was killed and may not have finished. Re-check reality (files, processes, logs), then continue from where you were.";
export const RESUME_SHOWN = "The box restarted: picking up where the last turn stopped";

export const LIMIT_TEXT =
  "Carl's usage limit has reset. The messages above that got no reply (his, or a wake or job report) were sent while it was reached: take them up now, in order, in one reply.";
export const LIMIT_SHOWN = "Usage limit reset: picking up where it stopped";

export const AUTO_RETRY_TEXT =
  "Your last reply failed before it finished (the API was overloaded or erroring, or the connection dropped), and the host is trying again by itself. Continue from where you were; re-check anything a command may have left half done.";
export const AUTO_RETRY_SHOWN = "Trying again by itself: the last reply failed before it finished";

export const SEND_NOW_TEXT =
  "Continue from Carl's latest delivered message after Send now interrupted the foreground step. Check unfinished work; do not repeat already delivered inputs.";
export const SEND_NOW_SHOWN = "Continuing after Send now";

/** cutText's first line (a restart ended this chat's background work). */
export const CUT_HEAD = "The box's server restarted (an update) while background work of this chat was running; those processes ended.";

const FIXED: [string, string][] = [
  [RESUME_TEXT, RESUME_SHOWN],
  [LIMIT_TEXT, LIMIT_SHOWN],
  [AUTO_RETRY_TEXT, AUTO_RETRY_SHOWN],
  [SEND_NOW_TEXT, SEND_NOW_SHOWN],
];

/** A wake the agent set itself (ScheduleWake, a laptop-build watch), by what it was sent and the line that goes with it:
 *  a wake the box has something to tell Carl about carries a line of its own (server/engine/wakes.ts `shown`). */
export const isReminder = (text: string, shown: string): boolean => /^Wake:/.test(text) && text.replace(/^Wake:\s*/, "").trim() === shown.trim();

/** The lines a wake may show Carl (a ship's end, a worker's). In a picture folded before reminders were marked, any other
 *  wake is taken for one. */
export const WAKE_LINE = /^(Shipped to main\b|Ship failed\b|Ship result |No ship result |Worker )/;

/** What Carl reads when the kernel ended a command for memory (the agent gets which one, and how big). */
export const ENDED_SHOWN = "Something the agent was running used too much memory and was stopped. The chat and its other work kept running.";

const OLD_WORKER = /^(Worker "[^\n]*?") (?:(stopped after vault-chat refused one of its calls) |(stopped to wait on its own background work), |has been stuck on one (?:tool|model) call(?=[ )])|(has done nothing) for (\d+ min): )/;
/** A line the box wrote until 2027-01 with a command, a path or a tool in it: the plain line. Any other: itself. */
export function plainLine(text: string): string {
  if (text.startsWith("Ended a command: ")) return ENDED_SHOWN;
  if (text.startsWith("The box restarted (an update) while background work ran: ")) return text.replace(/(\d+ background commands? ended) \([\s\S]*$/, "$1");
  const ship = /^Ship result (\S+?)(?:\.result)?:\s*\n/.exec(text);
  if (ship) return `${/^exit=0$/m.test(text) ? "Shipped to main" : "Ship failed"}: ${ship[1]}`;
  const m = OLD_WORKER.exec(text);
  if (!m) return text;
  const said = m[2] ? "stopped and may be blocked" : m[3] ? "stopped before it was done" : m[4] ? `has been quiet for ${m[5]}` : `has been on one step${/ for \d+ min$/.exec(text)?.[0] ?? " for a while"}`;
  return `${m[1]} ${said}`;
}

/** A user entry with no kind on it that is one of the box's own inputs: how it shows. Null: Carl's (or unknown). */
export function boxInputOf(text: string): { via: string; shown: string } | null {
  const t = text.trim();
  for (const [full, shown] of FIXED) if (t === full) return { via: "resume", shown };
  if (t.startsWith(CUT_HEAD)) {
    const n = (t.match(/^- SendMessage \{to: /gm) ?? []).length;
    return { via: "resume", shown: `The box restarted (an update) while background work ran${n ? `: resuming ${n} background worker${n > 1 ? "s" : ""}` : ""}` };
  }
  if (/^Wake: /.test(t)) return { via: "wake", shown: t.replace(/^Wake:\s*/, "") };
  if (/^Job \S+ [^\n]*\.\n--- last output ---\n/.test(t)) return { via: "job", shown: t };
  if (/^Delegated work (finished|failed)[^\n]*: "/.test(t)) return { via: "delegate", shown: t };
  return null;
}
