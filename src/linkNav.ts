import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { useStore } from "./store";
import { isBoxPath, readForPane } from "./boxFiles";
import { openChatLink, sayLink } from "./chatLink";
import { isWebAddress } from "./webPane";
import { openUrl, isExternalHref } from "./opener";
import { askLinkChoice } from "./LinkChoice";
import { pictureDropped } from "./imageZoom";
import { localPathFromUrl } from "./mdPipeline";
import { holdForSwap, releaseSwapHold, swapHeld } from "./swapHold";

function resolveRelative(baseFile: string, rel: string): string {
  const sep = baseFile.includes("\\") ? "\\" : "/";
  const baseParts = baseFile.slice(0, baseFile.lastIndexOf(sep)).split(sep);
  const relParts = rel.replace(/^\.\/+/, "").split(/[\/\\]/);
  for (const p of relParts) {
    if (p === "..") baseParts.pop();
    else if (p && p !== ".") baseParts.push(p);
  }
  return baseParts.join(sep);
}

const nameOf = (p: string) => p.split(/[\\/]/).pop() || p;

/** Where a click on `el` was. A key press on it (Enter: a click at 0,0) is at the element: under its first line, since a
 *  wrapped link's own box starts at the paragraph's left edge, not at the link. */
export function clickPoint(el: Element | null | undefined, e?: { clientX: number; clientY: number }): { x: number; y: number } | undefined {
  if (e && (e.clientX || e.clientY)) return { x: e.clientX, y: e.clientY };
  const r = el?.getClientRects?.()[0] ?? el?.getBoundingClientRect?.();
  return r && { x: r.left, y: r.bottom };
}

// Resolve a link href and open it in the viewer. Returns true if the
// link was handled (caller should preventDefault); false if it's a
// non-navigation href (in-page anchor, empty) that the caller should
// leave alone. `from`: the clicked element; a link in a file's tile (a
// note) opens beside that tile and the note stays (Carl 12-03), through
// the agent's own box:workspace openInPane {beside}. `click`: the click itself, for where a web link's choice shows.
export async function tryOpenLink(href: string | null | undefined, from?: Element | null, click?: { clientX: number; clientY: number }): Promise<boolean> {
  if (!href) return false;
  if (href.startsWith("#")) return false;

  if (isExternalHref(href)) {
    // A web link: Carl chooses the browser or a tile (src/LinkChoice.tsx), where he clicked.
    const at = /^https?:/i.test(href) ? clickPoint(from, click) : undefined;
    if (at && askLinkChoice(href, at.x, at.y)) return true;
    try {
      await openUrl(href);
    } catch (err) {
      console.error("[link] openUrl failed:", err);
    }
    return true;
  }

  // Other non-file schemes (tel:, ftp:, etc.) — preventDefault without
  // doing anything so the webview doesn't refresh.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.toLowerCase().startsWith("file:")) {
    return true;
  }

  // A file a chat's reply names is the conversation owner's, whatever is open here (src/chatLink.ts).
  const chat = from?.closest?.("[data-chat-link]")?.getAttribute("data-chat-link");
  if (chat) {
    await openChatLink(href, chat);
    return true;
  }

  const { vaultPath, setCurrentFile } = useStore.getState();
  const tile = from?.closest?.("[data-tile-kind='file'][data-tile]")?.getAttribute("data-tile") ?? null;
  // Relative to the note it is in (its pane's file), else the active one. A web page is no folder: then the vault's root.
  const base = (tile && from?.closest?.("[data-file]")?.getAttribute("data-file")) || useStore.getState().currentFile;
  const currentFile = isWebAddress(base) ? null : base;

  // Percent-escapes decoded: `[x](My%20Note.md)` (and a wiki link's
  // `[[My Note]]`) names the file "My Note.md".
  const cleaned = localPathFromUrl(href);
  let target: string | null = null;
  if (/^([a-zA-Z]:[\/\\]|[\/\\])/.test(cleaned)) {
    target = cleaned;
  } else if (currentFile) {
    target = resolveRelative(currentFile, cleaned);
  } else if (vaultPath) {
    target = `${vaultPath}/${cleaned}`;
  }

  if (!target) return true;

  // A link that doesn't resolve where it points (a wiki link `[[Note]]` to a
  // note in another folder, a path relative to some other note) opens the
  // vault file it names, matched by its path's tail.
  const candidates = [target];
  const byName = isBoxPath(target) ? null : findVaultFileByTail(cleaned);
  if (byName && byName !== target) candidates.push(byName);
  if (tile) {
    const known = (p: string) => useStore.getState().files.some((f) => !f.is_dir && f.path === p);
    const path = candidates.find(known) ?? target;
    const { relInVault } = await import("./fileChip");
    const { layoutOnLaptop } = await import("./layoutOnLaptop");
    const a = await layoutOnLaptop({ type: "layout", id: "", ops: [{ op: "openInPane", path: relInVault(path) || path, beside: tile }] });
    if (!a.ok) {
      console.error("[link] failed to open beside:", path, a.error);
      void sayLink(`${nameOf(cleaned)} could not be opened`);
    }
    return true;
  }
  for (const path of candidates) {
    try {
      setCurrentFile(path, await readForPane(path));
      return true;
    } catch (err) {
      if (path === candidates[candidates.length - 1]) console.error("[link] failed to open:", target, err);
    }
  }
  void sayLink(`${nameOf(cleaned)} could not be opened`);
  return true;
}

/** The vault file whose path ends with `rel` (`Note.md`, `lectures/Note.md`),
 *  preferring the shortest path; null if none. */
export function findVaultFileByTail(rel: string): string | null {
  const tail = rel.replace(/\\/g, "/").replace(/^(\.\.?\/)+/, "").toLowerCase();
  if (!tail) return null;
  let best: string | null = null;
  for (const f of useStore.getState().files) {
    if (f.is_dir) continue;
    const p = f.path.replace(/\\/g, "/").toLowerCase();
    if (p === tail || p.endsWith("/" + tail)) {
      if (!best || f.path.length < best.length) best = f.path;
    }
  }
  return best;
}

// Centralized anchor-click handler. Any click on an <a> anywhere in the
// window runs through tryOpenLink: external URLs dispatch to the OS
// browser, vault-relative / wiki / relative paths load into the viewer,
// in-page anchors pass through. Mounted in both the main window (App)
// and the chat popout (ChatWindow) so behavior is identical regardless
// of where the link is rendered.
export function useGlobalAnchorClickHandler(): void {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      if (e.button !== 0 && e.button !== 1) return;
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest?.("a") as HTMLAnchorElement | null;
      if (!anchor) return;
      // A button on a linked picture ("Larger", rows.tsx ChatPicture) is no click on the link.
      if (target?.closest("button")?.closest("a")) return;
      if (pictureDropped()) return;
      const href = anchor.getAttribute("data-href") ?? anchor.getAttribute("href");
      if (!href) return;
      if (href.startsWith("#")) return;
      e.preventDefault();
      e.stopPropagation();
      tryOpenLink(href, anchor, e).catch((err) => console.error("[link] failed:", err));
    };
    const onAuxClick = (e: MouseEvent) => {
      if (e.button === 1) onClick(e);
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      // A core swap (src/coreSwap.ts, src/swapHold.ts) loads the window on purpose, with the screen kept: no "Reload site?" there.
      if (swapHeld()) return;
      e.preventDefault();
    };
    // The guard is the app window's: a copy of the app framed in a pane (the preview harness in the viewer) never
    // asks, for its own Reload or for the window's.
    const guard = typeof window !== "undefined" && window.top === window;
    window.addEventListener("click", onClick, true);
    window.addEventListener("auxclick", onAuxClick, true);
    if (guard) window.addEventListener("beforeunload", onBeforeUnload);
    // The main window is about to swap the core: every window (a chat popout too) is loaded with it; a swap that did
    // not start lets them go again.
    const unlisten: (() => void)[] = [];
    let gone = false;
    for (const [ev, fn] of [["vc-core-swapping", () => void holdForSwap()], ["vc-core-swap-cancelled", releaseSwapHold]] as const) {
      void listen(ev, fn)
        .then((u) => (gone ? u() : unlisten.push(u)))
        .catch(() => {});
    }

    // Nuclear option: walk the DOM and strip `href` from every anchor
    // whose target is an internal link (vault:// / relative path / file:).
    // External http/https/mailto keep their href so hover tooltips work.
    const isExternal = (h: string) =>
      /^(https?:|mailto:|tel:)/i.test(h) || h.startsWith("#");
    const sanitize = (root: ParentNode) => {
      const anchors = root.querySelectorAll?.("a[href]");
      if (!anchors) return;
      anchors.forEach((a) => {
        const h = a.getAttribute("href");
        if (!h || isExternal(h)) return;
        if (!a.getAttribute("data-href")) a.setAttribute("data-href", h);
        a.removeAttribute("href");
      });
    };
    sanitize(document);
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const n of m.addedNodes) {
          if (n.nodeType === 1) sanitize(n as ParentNode);
        }
        if (m.type === "attributes" && m.target.nodeType === 1) {
          sanitize((m.target as ParentNode).parentNode as ParentNode);
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["href"],
    });

    return () => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("auxclick", onAuxClick, true);
      if (guard) window.removeEventListener("beforeunload", onBeforeUnload);
      gone = true;
      for (const u of unlisten) u();
      observer.disconnect();
    };
  }, []);
}
