// Projects for the clients (the laptop's folder picker and chat panel, the phone). A project is a folder with a
// conversation of its own (server/context/projects.ts); the list is the box's, whatever vault is open:
//   GET  /projects                         → {projects:[{slug, name, folder, vault, rel}]}: every vault's projects
//   POST /projects {folder}                → {ok, slug, name, convId}: a folder on the box made a project
//   POST /projects {name}                  → the same for a new folder of that name in the open vault ("+ New project");
//                                            {name, newFolder: true}: a new repo of its own in <vault-chat folder>/projects/
//   POST /api/v1/folders {op: rename|delete, path, name?}
//                                          → Carl's ⋯ on a folder that is not a project (server/folderOps.ts)
// and box:chats openProject (openProject below): Carl asked, in so many words, to start a project or to work on
// one — the same create-or-attach, then his screens and a live call follow to its thread.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { configureContext, ctxConfig, withVault, conversationRoot } from "./context/config";
import { allProjects, ensureProject, findProject, folderName, folderNameFor, makeProject } from "./context/projects";
import { slugify } from "./context/files";
import { ensureProjectThread } from "./engine/convs";
import { MAIN_ID, MAIN_TITLE, projectThreadId } from "../src/threads";
import { followCall } from "./voiceBrain";
import { masterDir, newMasterProject } from "./master";
import { checkFolder, deletedFolders, registeredFolder, registeredFolders } from "./projectFolders";
import { ownerVault } from "./convlog/log";
import { deleteFolder, folderOpsWalls, renameFolder } from "./folderOps";

function ready(vault: string): void {
  let v = "";
  try {
    v = ctxConfig().vault;
  } catch {
    /* not configured yet */
  }
  if (!v) configureContext({ vault });
}

export type VaultRef = { name: string; path: string; main?: boolean };

const fwd = (p: string) => p.split("\\").join("/");
const under = (p: string, dir: string) => {
  const r = relative(dir, p);
  return r === "" || (!!r && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};

/** A path from a client: absolute on the box, or relative to the vault-chat folder (the laptop's picker). */
export function boxPathOf(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim().replace(/\\/g, "/") : "";
  if (!s) return null;
  if (s.startsWith("/") || isAbsolute(s)) return resolve(s);
  const m = masterDir();
  if (!m) return null;
  const abs = resolve(m, s);
  return under(abs, resolve(m)) ? abs : null;
}

/** The vault that owns a project in `folder`: the (deepest) vault it is in, else the main vault. */
export function ownerOfFolder(folder: string, vaults: VaultRef[]): VaultRef {
  const owner = conversationRoot((vaults.find(v => v.main) ?? vaults[0]!).path);
  return vaults.find(v => resolve(v.path) === resolve(owner)) ?? { name: "Main", path: owner, main: true };
}

/** A slug in use anywhere on the box but `owner`'s own registry (a project, a deleted one, a thread in another log). */
function slugTaken(vaults: VaultRef[], owner: VaultRef): (slug: string) => boolean {
  return (slug) => {
    for (const v of vaults) {
      if (resolve(v.path) === resolve(owner.path)) continue;
      if (registeredFolder(v.path, slug) || Object.values(deletedFolders(v.path)).some((d) => d.slug === slug)) return true;
    }
    const at = ownerVault(projectThreadId(slug), owner.path);
    return !!at && resolve(at) !== resolve(owner.path);
  };
}

export type ProjectRow = { slug: string; name: string; folder: string; rel: string | null };

function relOf(abs: string): string | null {
  const m = masterDir();
  return m && under(resolve(abs), resolve(m)) ? fwd(relative(resolve(m), resolve(abs))) : null;
}

/** Global project list; `rel` is only the folder's display path (null outside the master folder). */
export function projectsList(vaults: VaultRef[]): { projects: ProjectRow[] } {
  const out: ProjectRow[] = [];
  const seen = new Set<string>();
  for (const v of vaults)
    for (const e of registeredFolders(v.path)) {
      if (seen.has(e.slug) || !existsSync(e.path)) continue;
      seen.add(e.slug);
      out.push({ slug: e.slug, name: folderName(e.path), folder: fwd(e.path), rel: relOf(e.path) });
    }
  return { projects: out.sort((a, b) => a.name.localeCompare(b.name)) };
}

/**
 * A folder made a project (`folder`: a folder on the box, absolute or relative to the vault-chat folder; Carl's ask
 * through box:chats openProject) or "+ New project" (`name`: a new folder of that name in `vault`, the open one): the project, registered in the vault
 * that holds the folder (else the main vault), and its one thread in that vault's log. `vaults`: every vault.
 */
export async function createProjectWithThread(
  vault: string,
  body: { name?: unknown; folder?: unknown; newFolder?: unknown },
  vaults: VaultRef[] = [{ name: "main", path: vault, main: true }],
): Promise<{ ok: true; slug: string; name: string; convId: string; created: boolean; folder: string; vault: string } | { error: string }> {
  ready(vault);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const wanted = body.folder !== undefined && body.folder !== null && body.folder !== "";
  let folder = wanted ? boxPathOf(body.folder) : null;
  // `newFolder: true`: a repo of its own, <vault-chat folder>/projects/<name> (its hub, synced with the laptop).
  if (!wanted && body.newFolder === true && name && masterDir()) {
    const r = await newMasterProject(slugify(name));
    if ("error" in r) return { error: r.error };
    folder = r.abs;
  }
  if (wanted && !folder) return { error: `"${String(body.folder).slice(0, 120)}" is not a folder in the vault-chat folder` };
  if (!folder && !name) return { error: "a folder or a name is required" };
  const here = vaults.find((v) => resolve(v.path) === resolve(vault)) ?? { name: "main", path: vault, main: true };
  // A file workspace or an external folder does not become a conversation owner.
  const owner = ownerOfFolder(folder ?? here.path, vaults);
  // "+ New project" with another vault open: the new folder is in that vault (as the form says), its thread the owner's.
  let made: string | undefined;
  if (!folder && name && resolve(here.path) !== resolve(owner.path) && !withVault(owner.path, () => findProject(name))) {
    const n = folderNameFor(name);
    if (!n) return { error: `"${name}" does not make a project name` };
    folder = join(here.path, n);
    if (!existsSync(folder)) made = mkdirSync(folder, { recursive: true });
  }
  try {
    const out = withVault(owner.path, () => {
      if (folder) {
        if (!existsSync(folder)) return { error: `${folder} does not exist on the box` };
        const c = checkFolder(owner.path, folder);
        if ("error" in c) return c;
        const had = registeredFolders(owner.path).some((e) => e.path === c.abs);
        const p = makeProject(c.abs, slugTaken(vaults, owner));
        return "error" in p ? p : { project: p, created: !had };
      }
      return ensureProject(name, slugTaken(vaults, owner));
    });
    if ("error" in out) {
      if (made) rmSync(made, { recursive: true, force: true });
      return { error: out.error };
    }
    const { project, created } = out;
    // A new project: a new thread even where a deleted project of that slug had one (box:chats restoreProject brings that back).
    const conv = await ensureProjectThread(owner.path, project.slug, project.name, { fresh: created });
    return { ok: true, slug: project.slug, name: project.name, convId: conv.id, created, folder: fwd(project.folder), vault: owner.name };
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) };
  }
}

/**
 * Carl's ⋯ on a folder in the picker: Rename or Delete (recoverable: server/folderOps.ts). A project's folder goes
 * through its project instead (Rename keeps its thread; Delete asks whether the folder goes too).
 */
export async function folderRoute(body: { op?: unknown; path?: unknown; name?: unknown }, vaults: VaultRef[]): Promise<Record<string, unknown>> {
  const w = folderOpsWalls();
  if (!w) return { ok: false, error: "folders are not available on this box" };
  const abs = boxPathOf(body.path);
  if (!abs) return { ok: false, error: `"${String(body.path ?? "").slice(0, 120)}" is not in the vault-chat folder` };
  for (const v of vaults) {
    const hit = registeredFolders(v.path).find((e) => resolve(e.path) === abs);
    if (hit) return { ok: false, error: `${folderName(abs)} is a project: use its own Rename or Delete`, project: hit.slug };
  }
  if (body.op === "rename") {
    const r = renameFolder(abs, String(body.name ?? ""), w);
    return "error" in r ? { ok: false, error: r.error } : { ok: true, path: fwd(r.path), rel: relOf(r.path) };
  }
  if (body.op === "delete") {
    const r = await deleteFolder(abs, w);
    return "error" in r ? { ok: false, error: r.error } : { ...r, where: fwd(r.where) };
  }
  return { ok: false, error: "op: rename or delete" };
}

export type OpenProjectDeps = {
  /** A signal on the vault's feed (/poll): {type:"follow", convId, title, project}; the laptop and the phone open that thread. */
  emit?: (ev: Record<string, unknown>) => void;
  /** The engine's /message: Carl's request goes to the thread, and the work runs there. */
  message?: (b: { convId: string; text: string; context?: string; queue?: boolean; source?: string }) => Promise<Record<string, unknown> | null>;
};

type Send = (b: { convId: string; text: string; context?: string; queue?: boolean; source?: string }) => Promise<Record<string, unknown> | null>;

/** The box's router (set at boot): a message to any conversation, on the engine of the vault that holds it; and
 *  every vault on the box. */
let route: Send | null = null;
let vaultsNow: (() => VaultRef[]) | null = null;
export function setConversationRouter(fn: Send, vaults: () => VaultRef[]): void {
  route = fn;
  vaultsNow = vaults;
}

/** A name that is really a path ("/home/…/research/Diffusion LM", "research/notes", "~/x"): never a project's name. */
const pathLike = (s: string) => /[\\/]/.test(s) || s.startsWith("~");

/**
 * openProject's folder: an absolute box path (or ~/…), or a folder relative to the vault named `vault` (any
 * registered vault; left out: relative to the vault-chat folder, as the app's picker sends it); the error says why not.
 */
export function openProjectFolder(rawFolder: string, rawVault: string, vaults: VaultRef[]): { abs: string } | { error: string } {
  const f = rawFolder.trim().replace(/\\/g, "/");
  const home = process.env.HOME || homedir();
  if (rawVault) {
    const low = rawVault.trim().toLowerCase();
    const v = vaults.find((x) => x.name.toLowerCase() === low || resolve(x.path) === resolve(rawVault.trim()));
    if (!v) return { error: `there is no vault "${rawVault}" (vaults: ${vaults.map((x) => x.name).join(", ")})` };
    if (f.startsWith("/") || isAbsolute(f) || f.startsWith("~")) return { error: "with vault, folder is relative to that vault (e.g. \"Diffusion LM\"); or leave vault out and give the full path" };
    const abs = resolve(v.path, f || ".");
    return under(abs, resolve(v.path)) ? { abs } : { error: `${f} is not inside the vault ${v.name}` };
  }
  if (f === "~" || f.startsWith("~/")) return { abs: resolve(join(home, f.slice(1))) };
  const abs = boxPathOf(f);
  return abs ? { abs } : { error: `"${f.slice(0, 120)}" is not a folder on the box: give a full path, or vault plus a folder in it` };
}

/** box:chats openProject: Carl's explicit ask to start or work on a project (or go back to Main). Never throws. */
export async function openProject(vault: string, args: Record<string, unknown>, d: OpenProjectDeps = {}): Promise<{ ok: boolean; text: string; convId?: string }> {
  const want = typeof args.project === "string" ? args.project.trim() : "";
  const rawFolder = typeof args.folder === "string" ? args.folder.trim() : "";
  const rawVault = typeof args.vault === "string" ? args.vault.trim() : "";
  if (!want && !rawFolder) return { ok: false, text: "openProject needs project: the name Carl said (or \"main\"), or folder: the folder to work in." };
  if (want && !rawFolder && pathLike(want))
    return { ok: false, text: `project is a name, and "${want}" is a path. Nothing changed. For a folder, call openProject with folder (a full path on the box, or vault plus a folder in it), e.g. {folder: "${want}", create: true}.` };
  const request = typeof args.request === "string" ? args.request.trim() : "";
  const vaults = vaultsNow?.() ?? [{ name: "main", path: vault, main: true }];
  let convId: string;
  let title: string;
  let slug: string | null = null;
  let created = false;
  let folder: string | null = null;
  try {
    ready(vault);
    const low = want.toLowerCase();
    const isMain = !rawFolder && /^main$/i.test(want);
    let target: string | null = null;
    if (rawFolder) {
      const t = openProjectFolder(rawFolder, rawVault, vaults);
      if ("error" in t) return { ok: false, text: `No project: ${t.error}. Nothing changed.` };
      target = t.abs;
    }
    const all = isMain ? [] : withVault(vault, () => allProjects());
    const found = isMain ? null : target ? all.find((p) => resolve(p.folder) === target) : all.find((p) => p.slug === want || p.name.toLowerCase() === low);
    if (isMain) {
      convId = MAIN_ID;
      title = MAIN_TITLE;
    } else if (found) {
      convId = (await ensureProjectThread(ownerVault(projectThreadId(found.slug), conversationRoot(vault)) ?? conversationRoot(vault), found.slug, found.name)).id;
      slug = found.slug;
      title = found.name;
      folder = fwd(found.folder);
    } else if (args.create === true && target) {
      // A new folder is made only inside a registered vault (never its .git or .vault-chat), and taken back when the
      // project is refused.
      let made: string | undefined;
      if (!existsSync(target)) {
        const inVault = vaults.some((v) => {
          const r = relative(resolve(v.path), target!);
          return !!r && under(target!, resolve(v.path)) && ![".git", ".vault-chat"].includes(r.split(sep)[0]!);
        });
        if (!inVault) return { ok: false, text: `The project was not made: ${target} does not exist (a new folder is made only inside a vault). Nothing changed.` };
        made = mkdirSync(target, { recursive: true });
      }
      const r = await createProjectWithThread(vault, { folder: target }, vaults);
      if ("error" in r) {
        if (made) rmSync(made, { recursive: true, force: true });
        return { ok: false, text: `The project was not made: ${r.error}. Nothing changed.` };
      }
      ({ convId, slug, created, folder } = r);
      title = r.name;
    } else if (args.create === true) {
      const r = await createProjectWithThread(vault, { name: want }, vaults);
      if ("error" in r) return { ok: false, text: `The project was not made: ${r.error}.` };
      ({ convId, slug, created, folder } = r);
      title = r.name;
    } else if (target) {
      return { ok: false, text: `There is no project at ${fwd(target)}. Nothing changed. If Carl asked to start one there, call box:chats openProject again with create: true.` };
    } else {
      const names = all.map((p) => p.name);
      return {
        ok: false,
        text: `Carl has no project "${want}" (${names.length ? `his projects: ${names.join(", ")}` : "he has none yet"}). Nothing changed. If he asked to start it, call box:chats openProject again with create: true; otherwise ask him which one he means.`,
      };
    }
  } catch (e) {
    return { ok: false, text: `openProject failed: ${(e as Error)?.message ?? String(e)}. Nothing changed.` };
  }
  // The surfaces follow: the laptop and the phone open the thread; a live call's lines, tools and updates go there.
  d.emit?.({ type: "follow", convId, title, ...(slug ? { project: slug } : {}), ...(created ? { created: true } : {}) });
  const call = followCall(vault, convId);
  let handed = "";
  const send = route ?? d.message;
  if (request && send) {
    const out = await send({ convId, text: request, queue: true, context: `[Carl asked for this and you moved to ${slug ? `the thread of his project "${title}"` : "Main"} to do it (box:chats openProject). Do it here.]` }).catch((e) => ({ error: (e as Error)?.message ?? String(e) }));
    handed = out && !out.error ? " His request went to that thread, which is doing it now: don't do it here too." : ` His request did not reach that thread (${String(out?.error ?? "no answer")}): do it there with him.`;
  }
  const where = slug ? `${created ? "Started" : "Opened"} project ${title} (the folder ${folder}); its thread is ${convId}` : "Back in Main";
  return { ok: true, convId, text: `${where}. His screens${call ? " and the live call" : ""} are there now; what he says next arrives there.${handed}` };
}
