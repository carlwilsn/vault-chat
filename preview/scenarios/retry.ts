// A request that fails and pi retries it (pi's auto_retry, src/convlog/reduce.ts): while it retries, one quiet
// grey "Retrying…" and no red line; a retry that recovers leaves nothing of it; a turn that ends on the failure
// shows one red line, said once, with Try again (a turn that continues, shown as "↻ Trying again").
import type { Scenario, Step } from "./types";
import * as P3 from "./phase3";

const ASK = "Which of my linear algebra notes covers the spectral theorem?";
const COMPOSER = "textarea[placeholder]";

const fresh: Step = {
  run: async () => {
    const { useStore } = await import(/* @vite-ignore */ "/src/store.ts");
    useStore.getState().newConversation();
  },
};

/** Play records on the fake box for the open chat (what pi writes and emits). */
const onBox = (f: (box: any, conv: string) => void): Step => ({
  run: async () => {
    const { useStore } = await import(/* @vite-ignore */ "/src/store.ts");
    const conv = useStore.getState().activeConversationId as string;
    (window as any).__preview.boxPlay({ log: (box: any) => f(box, conv) });
  },
});

/** pi's failed request: its error message (written), then its auto_retry_start (live). */
const failed = (box: any, conv: string, attempt: number) => {
  box.entry(conv, { type: "message", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error.", timestamp: box.stamp() } });
  box.live(conv, { type: "auto_retry_start", attempt, maxAttempts: 4, delayMs: 2000, errorMessage: "Connection error." });
};

const asked: Step[] = [
  { chat: true },
  fresh,
  { sleep: 400 },
  { type: ASK, into: COMPOSER },
  { key: "Enter", target: COMPOSER },
  { sleep: 800 },
  onBox((box, conv) => {
    box.tool(conv, "glob-1", "Glob", { pattern: "**/*spectral*" }, "courses/linear-algebra/spectral.md");
  }),
  { sleep: 300 },
];

const retrying: Step[] = [...asked, onBox((box, conv) => failed(box, conv, 1)), { sleep: 500 }];

const recovered: Step[] = [
  ...retrying,
  onBox((box, conv) => {
    box.say(conv, "**courses/linear-algebra/spectral.md** — it states the spectral theorem for real symmetric matrices and proves it by induction on the dimension.");
    box.live(conv, { type: "auto_retry_end", success: true, attempt: 1 });
    box.endTurn(conv);
  }),
  { sleep: 600 },
];

const gaveUp: Step[] = [
  ...retrying,
  onBox((box, conv) => {
    for (const a of [2, 3, 4]) failed(box, conv, a);
    box.entry(conv, { type: "message", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error.", timestamp: box.stamp() } });
    box.live(conv, { type: "auto_retry_end", success: false, attempt: 4, finalError: "Connection error." });
    box.endTurn(conv, "failed");
  }),
  { sleep: 600 },
];

/** The box restarted under a running worker and sent the agent its resume instruction (src/convlog/boxInputs.ts):
 *  one from a chat before the kind rode on the entry (recognized by its text), one with it. Neither is Carl's. */
const CUT = [
  "The box's server restarted (an update) while background work of this chat was running; those processes ended.",
  "Resume each of these Agent-tool workers NOW, in this turn, one SendMessage call each (a send resumes it from its transcript, with its whole context; load SendMessage first with ToolSearch {query: \"select:SendMessage\"} if you do not have it):",
  '- SendMessage {to: "a20ec9c1f194ccb4c", message: "The box restarted under you (an update): the command you were running may have been killed. Re-check its effect, then continue your task where you stopped."}  (Deep design: landing = inference)',
  "If one says it cannot be found or already finished, check box:jobs (PluginAct list) and go on. Their reports arrive as usual: do not wait for them.",
  "Then end your turn with at most one short line; nothing else needs saying.",
].join("\n");
const resumed: Step[] = [
  ...asked,
  onBox((box, conv) => {
    box.say(conv, "Started a worker on it; I'll report when it's done.");
    box.endTurn(conv);
    box.startTurn(conv, "resume");
    box.entry(conv, { type: "message", message: { role: "user", content: [{ type: "text", text: CUT }], timestamp: box.stamp() } });
    box.say(conv, "Resumed the worker.");
    box.endTurn(conv);
    box.startTurn(conv, "resume");
    box.entry(conv, { type: "message", message: { role: "user", content: [{ type: "text", text: CUT }], timestamp: box.stamp() } }, { clientId: "box-2", via: "resume", shown: 'The box restarted (an update) while background work ran: resuming 1 background worker ("Deep design: landing = inference")' });
    box.say(conv, "Resumed the worker again.");
    box.endTurn(conv);
  }),
  { sleep: 600 },
];

/** Turns the box woke the chat with (server/engine/engine.ts tickJobs, wakes), two of them folded as Carl's before the kind
 *  rode on the entry (a checkpoint kept that fold: Carl saw a job's end as his own bubble on 2026-12-10). A finished job
 *  leaves no row (the reply carries it), a failed one is a quiet row with its output, a wake a grey line with a clock. */
const JOB_OLD = "Job job-dollar-verify-mxg8nftv finished: exit 0.\n--- last output ---\nindirect=[] len=[] pid=[$]\n[exit 0]";
const JOB_FAIL = "Job kr-pct-probe-mxg5yc67 finished: exit 2.\n--- last output ---\npct=[%n %h 100%]\nbash: line 1: ${!v}: bad substitution\n[exit 2]";
const jobEnded: Step[] = [
  ...asked,
  onBox((box, conv) => {
    box.say(conv, "Started the check as a job; it reports here when it ends.");
    box.endTurn(conv);
    box.startTurn(conv, "wake");
    box.entry(conv, { type: "message", message: { role: "user", content: [{ type: "text", text: JOB_OLD }], timestamp: box.stamp() } }, { via: "chat" });
    box.say(conv, "That's the test job I just reported on. Nothing new.");
    box.endTurn(conv);
    box.startTurn(conv, "wake");
    box.entry(conv, { type: "message", message: { role: "user", content: [{ type: "text", text: JOB_FAIL }], timestamp: box.stamp() } }, { via: "chat" });
    box.say(conv, "The probe failed on the indirect expansion; fixing that.");
    box.endTurn(conv);
    box.startTurn(conv, "wake");
    box.entry(conv, { type: "message", message: { role: "user", content: [{ type: "text", text: "Wake: check whether the ship landed" }], timestamp: box.stamp() } }, { via: "chat" });
    box.say(conv, "The ship landed.");
    box.endTurn(conv);
  }),
  { sleep: 600 },
];

const base = {
  group: "Chat · a failed request",
  clock: "2026-10-26T10:00:00",
  model: "openai/gpt-6.1-sol",
  build: P3.build,
  surfaces: ["desktop" as const],
};

export const retryScenarios: Scenario[] = [
  {
    ...base,
    group: "Chat · the box's own turns",
    id: "box-resume-quiet",
    title: "The box restarted and resumed a worker — a quiet line, not Carl's message",
    notes: "The restart's resume instruction to the agent shows as one grey line with a clock (an old chat's, known by its text; a new one's, by the kind on its entry), never as Carl's bubble.",
    open: resumed,
  },
  {
    ...base,
    group: "Chat · the box's own turns",
    id: "box-job-quiet",
    title: "A job ended and woke the chat — a quiet row, not Carl's message",
    notes: "A finished job (folded as Carl's in an old picture, known by its text) leaves no bubble; a failed one is one quiet row that opens to its last output; a wake is a grey line with a clock. None is Carl's bubble.",
    open: jobEnded,
  },
  {
    ...base,
    id: "retry-running",
    title: "A request failed and pi retries it — one quiet line",
    notes: "The model's request dropped (the box's \"Connection error.\") and pi retries it: one grey “Retrying…” under the work, no red line, no error text.",
    open: retrying,
  },
  {
    ...base,
    id: "retry-recovered",
    title: "The retry worked — nothing of it is left",
    notes: "retry-running, then the retry answers: the reply, and no trace of the failed request or the retry.",
    open: recovered,
  },
  {
    ...base,
    id: "retry-failed",
    title: "Every retry failed — one red line, with Try again",
    notes: "Five tries, all dropped: the turn ends on one red line, said once (“Couldn't get a reply (tried 5 times): Connection error.”), with Try again.",
    open: gaveUp,
  },
];
