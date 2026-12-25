// Background tasks: the agent's workers and jobs, as the agent reads them (app/chat's tasks: name, latest step, time).
// The chat draws none of them (Carl, 2026-12-25); a finished task's result is the agent's next message.
// (Structural types only.)
export type TaskRec = { threadId: string; title?: string; task?: string; prompt?: string; state?: string; status?: string; startedAt?: number; endedAt?: number; toolCallId?: string; activity?: string; steps?: number; said?: string; activityAt?: number; background?: boolean };
export type TaskState = "running" | "done" | "failed" | "stopped";

export function taskState(s: TaskRec): TaskState {
  const st = String(s.state ?? s.status ?? "running");
  if (st === "running") return "running";
  if (st === "completed") return "done";
  if (st === "stopped") return "stopped";
  return "failed";
}

export function taskName(s: TaskRec): string {
  return String(s.title || s.task || s.prompt || "background task")
    .replace(/\s+/g, " ")
    .trim();
}

/** How long a task ran (to now while it runs). */
export function taskElapsed(s: TaskRec, now = Date.now()): number {
  const start = Number(s.startedAt) || now;
  const end = taskState(s) === "running" ? now : Number(s.endedAt) || now;
  return Math.max(0, end - start);
}

/** What a task is doing, in a few words: its latest step while it runs ("writing physics.html · 6 steps"). */
export function taskActivity(s: TaskRec): string {
  const st = taskState(s);
  const steps = Number(s.steps) || 0;
  const stepWord = steps ? `${steps} step${steps === 1 ? "" : "s"}` : "";
  if (st !== "running") return [st === "done" ? "done" : st === "stopped" ? "stopped" : "failed", stepWord].filter(Boolean).join(" · ");
  return [s.activity || "starting", stepWord].filter(Boolean).join(" · ");
}

