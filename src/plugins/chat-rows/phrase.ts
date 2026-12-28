// What a tool call is doing, in plain words ("Reading Homework 4", "Searching the web for …"): the words on a run of
// steps while it works and on each step once opened. Never the tool's own name: one it does not know reads from its
// verb ("ListProjects": "Listing projects"), else "Using a tool".

/** Verbs that start a command's own description or a tool's name, as they read while it happens. */
const DOING: Record<string, string> = Object.fromEntries(
  ("add adding|analyze analyzing|apply applying|ask asking|back backing|build building|bundle bundling|calculate calculating|capture capturing|change changing|check checking|clean cleaning|clear clearing|click clicking|clone cloning|close closing|collect collecting|commit committing|compare comparing|compile compiling|compute computing|confirm confirming|convert converting|copy copying|count counting|create creating|crop cropping|cut cutting|delete deleting|deploy deploying|diff comparing|download downloading|draw drawing|dump dumping|edit editing|exercise exercising|export exporting|extract extracting|fetch fetching|filter filtering|find finding|fix fixing|format formatting|gather gathering|generate generating|get getting|give giving|grep searching|group grouping|inspect inspecting|install installing|join joining|kill stopping|launch launching|list listing|load loading|locate locating|look looking|make making|mark marking|match matching|measure measuring|merge merging|move moving|navigate opening|open opening|parse parsing|peek looking|play playing|post posting|prepare preparing|preview previewing|print printing|probe probing|pull pulling|push pushing|put putting|read reading|rebase rebasing|rebuild rebuilding|record recording|remove removing|rename renaming|render rendering|replace replacing|report reporting|rerun rerunning|reset resetting|resize resizing|restart restarting|restore restoring|run running|sample sampling|save saving|scan scanning|search searching|see seeing|select selecting|send sending|set setting|show showing|sort sorting|split splitting|stage staging|start starting|stop stopping|submit submitting|summarize summarizing|sync syncing|take taking|test testing|time timing|trace tracing|trim trimming|try trying|type typing|update updating|upload uploading|verify verifying|view viewing|wait waiting|walk walking|watch watching|write writing")
    .split("|").map((p) => p.split(" ") as [string, string]),
);

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const str = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
const short = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** "Check the build and push it" → "Checking the build and pushing it"; words that start with no verb it knows stay. */
export function doing(s: string): string {
  const m = /^([A-Za-z]+)\b(.*)$/s.exec(s);
  const first = m && DOING[m[1]!.toLowerCase()];
  if (!m || !first) return cap(s);
  return cap(first + m[2]!.replace(/(,? and |, )([a-z]+)(?= (?:the|a|an|it|its|them|their|every|each|all|both|what|how|whether|this|that)\b)/g, (all, join: string, v: string) => (DOING[v] ? join + DOING[v] : all)));
}

/** A file as Carl would say it: its name, a note's or a paper's without its ending. */
function file(v: unknown): string {
  const p = str(v).replace(/[\\/]+$/, "");
  const name = p.split(/[\\/]/).pop() ?? "";
  return short(name.replace(/\.(?:md|markdown|pdf|html?|txt)$/i, ""), 60);
}
const about = (verb: string, what: string, bare: string) => (what ? `${verb} ${what}` : bare);
/** Words to search for, when they read as words (a pattern does not). */
const words = (v: unknown): string => {
  const s = str(v);
  return s && s.length <= 48 && /^[\p{L}\p{N}][\p{L}\p{N} ,.'’-]*$/u.test(s) ? ` for “${s}”` : "";
};
const host = (v: unknown): string => {
  try {
    return new URL(str(v)).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

type In = Record<string, unknown>;
const path = (i: In) => file(i.file_path ?? i.path ?? i.notebook_path);
const worker = (i: In) => `Starting a worker${str(i.description) ? `: ${short(str(i.description), 60)}` : ""}`;
const reading = (i: In) => about("Reading", path(i), "Reading a file");
const editing = (i: In) => about("Editing", path(i), "Editing a file");
const checkingWork = () => "Checking the background work";
const planning = () => "Updating the plan";
const reminding = () => "Setting a reminder";
const chats = () => "Looking through your chats";

const KNOWN: Record<string, (i: In) => string> = {
  bash: (i) => (str(i.description) ? short(doing(str(i.description))) : "Running a command"),
  read: reading,
  write: (i) => about("Writing", path(i), "Writing a file"),
  edit: editing,
  multiedit: editing,
  notebookedit: editing,
  grep: (i) => `Searching the files${words(i.pattern)}`,
  glob: () => "Finding files",
  ls: (i) => about("Looking in", path(i), "Looking through the files"),
  lookup: (i) => `Searching your notes${words(i.query)}`,
  searchhistory: (i) => `Searching your chats${words(i.query)}`,
  pdfread: reading,
  pdfpages: reading,
  websearch: (i) => `Searching the web${words(i.query)}`,
  webfetch: (i) => about("Reading", host(i.url), "Reading a web page"),
  agent: worker,
  task: worker,
  delegate: worker,
  subagent: worker,
  sendmessage: () => "Messaging a worker",
  taskstop: () => "Stopping a worker",
  taskoutput: checkingWork,
  joblist: checkingWork,
  jobstatus: checkingWork,
  listagents: checkingWork,
  jobstop: () => "Stopping a background job",
  startjob: (i) => (str(i.name) ? `Starting a background job: ${short(str(i.name).replace(/[-_]+/g, " "), 60)}` : "Starting a background job"),
  todowrite: planning,
  taskcreate: planning,
  taskupdate: planning,
  taskget: planning,
  tasklist: planning,
  toolsearch: () => "Finding the right tool",
  skill: () => "Reading how this is done",
  monitor: () => "Waiting for a result",
  waitfor: () => "Waiting for a result",
  schedulewake: reminding,
  schedulewakeup: reminding,
  croncreate: reminding,
  askuser: () => "Asking you",
  askuserquestion: () => "Asking you",
  notify: () => "Sending you an alert",
  show: (i) => about("Opening", host(i.url) || path(i), "Opening it for you"),
  screen: () => "Looking at your screen",
  recordui: () => "Trying it in a browser",
  laptopbuild: () => "Checking your laptop’s version",
  pluginread: (i) => (/^box:(jobs)$/.test(str(i.plugin)) ? checkingWork() : /^box:(notes)$/.test(str(i.plugin)) ? "Reading your notes" : /^box:(chats|history)$/.test(str(i.plugin)) ? chats() : "Checking the app"),
  pluginact: (i) => {
    const p = str(i.plugin);
    if (p === "box:jobs") return checkingWork();
    if (p === "box:chats" || p === "box:history") return chats();
    if (p === "box:notes") return "Updating your notes";
    if (p === "box:workspace") return /webPage|background/.test(str(i.action)) ? "Using a web page" : "Arranging your screen";
    if (p === "box:settings") return "Changing a setting";
    return "Working in the app";
  },
  recentactivity: () => "Looking at what you did",
  submitchange: () => "Sending the change for checks",
  note: () => "Writing a note",
  // Ctrl+K's own (server/engine/proposeEdit.ts).
  proposeedit: (i) => (!i.image ? "Writing the change" : (i.image as In).of ? "Changing the picture" : "Drawing the picture"),
};

/** A name in words: "ListProjects", "list_projects" → "list projects". */
const inWords = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-_.:]+/g, " ").trim().toLowerCase();

/** A call that sets the agent a reminder: what it wrote there is its own, never shown in the chat. */
export const isReminderCall = (name: string): boolean => KNOWN[name.replace(/^mcp__vault_?chat__/i, "").toLowerCase()] === reminding;

/** The call in plain words. `input`: its arguments, left out while they are still being written. */
export function toolPhrase(name: string, input?: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as In;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  const own = mcp ? mcp[2]! : name;
  const server = mcp && !/^vault_?chat$/i.test(mcp[1]!) ? mcp[1]! : "";
  if (/chrome|browser|playwright/i.test(server)) return "Using your browser";
  const known = server ? undefined : KNOWN[own.toLowerCase()];
  if (known) return known(i);
  const said = inWords(own).split(" ");
  if (DOING[said[0]!] && said.length > 1) return cap(short([DOING[said[0]!], ...said.slice(1)].join(" "), 60));
  return server ? `Using ${inWords(server.replace(/^claude_ai_/i, "")).replace(/\b[a-z]/g, (c) => c.toUpperCase())}` : "Using a tool";
}

type Call = { name: string; input?: unknown; result?: string; inputChars?: number };
/** What the turn is on now: its running call (the first still open, so a fast one never hides a slow one), else thinking. */
export function workingWords(tools: readonly Call[]): string {
  const now = tools.find((t) => t.result === undefined);
  return now ? toolPhrase(now.name, now.inputChars ? undefined : now.input) : "Thinking";
}

export const stepsWords = (n: number): string => `${n} step${n === 1 ? "" : "s"}`;
