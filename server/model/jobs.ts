// The jobs noun (report 24 §4, noun 6): the asking conversation's background work. Its Agent-tool workers (state read
// from their transcripts: running / waiting on a tool / idle / finished / interrupted by a restart), its background
// workers (a `subagent` call moved to the background) and its StartJob shell jobs. Read: the list and one job's
// progress line. Act: stop a worker or a job, steer a worker: the same path the chat's background-task chip takes
// (Stop / Steer, POST /api/v1/conversations/:id/subagents/:sid/{stop,steer} → Engine.jobControl), so the agent and
// Carl stop the same thing the same way. Starting one stays the StartJob tool (it owns the turn's wake on its end).
// Watched on the events its sources give (ctl.watch): no re-reading on a timer.
// Was the JobList, JobStatus, JobStop and JobSteer tools and the list-only box:jobs offer.
import type { Noun } from "./index";
import { landingConfig, onLanded, shipsText } from "../landing";

/** What the engine gives the noun for one conversation. `turn`: the asker owns a turn (a side thread or an external
 *  client reads, never stops or steers). */
export type JobsCtl = {
  list: (all: boolean) => string;
  status: (id: string, tail?: number) => string;
  control: (id: string, op: "stop" | "steer", text?: string) => Promise<{ ok: boolean; text: string }>;
  turn: boolean;
  /** Start one Claude Code run as a job (jobs.ts claudeRunCommand): prompt file, model, fast mode. */
  claude?: (a: { prompt: string; model: string; fast?: boolean; effort?: string; parallel?: number; name?: string; timeout?: string }) => { ok: boolean; text: string };
  /** Call `fn` when the work may have changed: the conversation's records (a worker's row), its workers' transcripts
   *  and the StartJob registry and logs being written. Returns the undo. */
  watch: (fn: () => void) => () => void;
};

const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description: string) => ({ type: "string", description });

export function jobsNoun(ctl: JobsCtl): Noun {
  const owned = (op: string) => (ctl.turn ? null : { ok: false, text: `${op} needs an owning turn: this request only reads jobs. Nothing was changed.` });
  return {
    id: "jobs",
    name: "Jobs",
    state: {
      list: {
        description: "this conversation's background work: Agent-tool workers (id, task, state from their transcripts: running / waiting on tool X / IDLE / finished / interrupted by a restart, last tool, tool calls, age; an interrupted or idle one shows its SendMessage resume), background workers and StartJob shell jobs (id, state, age, command)",
        read: () => ctl.list(false),
      },
      ships: {
        description:
          "the box's recent accepted ships and whether each LANDED: every part it changed runs it where Carl uses it (laptop core: his OK on the Ready card; box server; laptop app: the installer). Not landed: what it still waits on. Say shipped/landed only for a LANDED one (<name>.landed beside its .result). LATER CHECKS FAILED: its slow checks failed after acceptance and no later main fixes them yet (the Ready card says so too). The watch fires when one lands or that changes",
        read: () => {
          const c = landingConfig();
          return c ? shipsText({ ...c, now: Date.now() }) : "Ships are not followed on this server (only the box follows them).";
        },
      },
    },
    actions: {
      list: {
        readOnly: true,
        description: "the list; all: true for every StartJob job in the vault and finished workers of the last days",
        args: obj({ all: { type: "boolean" } }),
        run: (a) => ({ ok: true, text: ctl.list(a.all === true) }),
      },
      status: {
        readOnly: true,
        description: "one job's progress now, without waiting for it: a worker (its id or first 6+ characters: state, last tool and when, tool calls, files written, its latest words) or a StartJob job (state, last output lines)",
        args: obj({ id: str("its id, from the list"), tail: { type: "number", description: "output lines (StartJob)" } }, ["id"]),
        run: (a) => ({ ok: true, text: ctl.status(String(a.id ?? "").trim(), Number(a.tail) || undefined) }),
      },
      stop: {
        description: "stop a running worker or StartJob job by its id (a stopped worker's turn still follows, saying it was stopped)",
        args: obj({ id: str("its id, from the list") }, ["id"]),
        run: (a) => owned("stop") ?? ctl.control(String(a.id ?? "").trim(), "stop"),
      },
      steer: {
        description: "pass Carl's change to a running background worker (\"make it shorter\"): it takes it up after its current step and keeps going",
        args: obj({ id: str("its id, from the list"), message: str("the change, in Carl's words") }, ["id", "message"]),
        run: (a) => owned("steer") ?? ctl.control(String(a.id ?? "").trim(), "steer", String(a.message ?? "").trim()),
      },
      ...(ctl.claude
        ? {
            claude: {
              description:
                "start Claude Code runs (`claude -p`) as one job, to compare models, prompts or fast mode: the prompt from a file (or every *.txt in a folder), no tools (it answers in text), no MCP, a clean config (no memory or settings of Carl's). Each run's stream-json goes to <prompt>.jsonl beside its prompt, each line prefixed with the ms it arrived (first line: start); the job's log has one line per finished run. It ends like a StartJob job (a wake turn with its exit). Fast mode bills usage credits",
              args: obj(
                {
                  prompt: str("absolute path of a prompt file, or of a folder: every *.txt in it is a run"),
                  parallel: { type: "number", description: "runs at once for a folder (1-8, default 1)" },
                  model: str("opus, sonnet, haiku or a full model id"),
                  fast: { type: "boolean", description: "fast mode (--settings {fastMode: true})" },
                  effort: str("low | medium | high | xhigh | max (default: the CLI's)"),
                  name: str("the job's name"),
                  timeout: str("e.g. 30m (default 24h)"),
                },
                ["prompt", "model"],
              ),
              run: (a: Record<string, unknown>) =>
                owned("claude") ??
                ctl.claude!({ prompt: String(a.prompt ?? ""), model: String(a.model ?? ""), fast: a.fast === true, ...(a.parallel ? { parallel: Number(a.parallel) } : {}), ...(a.effort ? { effort: String(a.effort) } : {}), ...(a.name ? { name: String(a.name) } : {}), ...(a.timeout ? { timeout: String(a.timeout) } : {}) }),
            },
          }
        : {}),
    },
    watch: (fn) => {
      const a = ctl.watch(fn), b = onLanded(fn);
      return () => (a(), b());
    },
  };
}
