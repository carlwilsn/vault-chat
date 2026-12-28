// The agent acting in a vault HTML page in a pane (box:workspace webPage, as in a web page): the page is a sandboxed
// frame, and the bridge in its head (src/webDrive.ts PAGE_DRIVE_BRIDGE) runs the steps this posts to it. Carl's own
// click or key in the page ends the run there. While a run goes on the frame carries data-vc-driven: the page may not
// send a chat message then (src/liveBridge.ts), since a message to a chat is Carl's.
import { useEffect, type RefObject } from "react";
import { useStore } from "./store";
import { answerOf, framedJs, seenOf, type DriveOp } from "./webDrive";
import { registerWebPane } from "./webPane";
import { lookAt } from "./pageSnap";
import { ROUTINE_ATTR } from "./liveBridge";

const DRIVEN = "data-vc-driven";
let n = 0;

export function usePageDrive(frame: RefObject<HTMLIFrameElement | null>, path: string | null | undefined, doc: string | null): void {
  // One viewer that becomes two tiles (or back) keeps this page and gives its pane another name: registered again under it.
  const names = useStore((s) => (s.panes.length >= 2 ? s.panes.map((p) => p.id).join() : ""));
  useEffect(() => {
    const key = frame.current?.closest("[data-look-pane]")?.getAttribute("data-look-pane");
    if (!key || !path) return;
    const asked = new Map<string, (d: { answer?: unknown; need?: unknown }) => void>();
    const on = (e: MessageEvent) => {
      const id = (e.data as { vcDriven?: unknown } | null)?.vcDriven;
      if (e.source !== frame.current?.contentWindow) return;
      if (typeof id === "string") asked.get(id)?.(e.data);
      const over = e.data as { vcOver?: unknown; vcHand?: unknown } | null;
      if (over?.vcOver === 1 || over?.vcHand === 1) frame.current?.removeAttribute(DRIVEN);
    };
    window.addEventListener("message", on);
    const ask = (op: unknown, js?: string) =>
      new Promise<{ answer?: unknown; need?: unknown }>((resolve, reject) => {
        const to = frame.current?.contentWindow;
        if (!to) return reject(new Error("the page is not open"));
        const id = `h${++n}`;
        const end = () => (clearTimeout(t), asked.delete(id));
        const t = setTimeout(() => (end(), reject(new Error("the page did not answer (it is loading, or its script is busy)"))), 4000);
        asked.set(id, (d) => (end(), resolve(d)));
        to.postMessage({ vcDrive: { id, op, ...(js ? { js } : {}) } }, "*");
      });
    let still: ReturnType<typeof setTimeout> | undefined;
    const drive = async (op: DriveOp & { hold?: string }) => {
      const f = frame.current;
      if (op.hold) {
        clearTimeout(still);
        f?.setAttribute(DRIVEN, "");
        if (op.op === "routine") f?.setAttribute(ROUTINE_ATTR, "");
      }
      let d = await ask(op);
      // A page not driven yet (or loaded again since) has no script: it comes with the step.
      if (d.need) d = await ask(op, framedJs());
      const a = answerOf(d.answer);
      if (!a) throw new Error("the page did not answer the step");
      // Its own code may still be answering the last click; his own hand ends it at once.
      if (a.took) f?.removeAttribute(DRIVEN);
      // (A routine goes on: so does the agent's hand, until the page says it is over.)
      else if (op.op === "release" && !a.still) still = setTimeout(() => f?.removeAttribute(DRIVEN), 1000);
      return a;
    };
    const read = async (settled?: boolean) => {
      if (settled) await new Promise((r) => setTimeout(r, 350));
      const a = await drive({ op: "read" });
      if (a.error) throw new Error(String(a.error));
      useStore.getState().setWebPage(path, seenOf(a));
    };
    const off = registerWebPane(key, { live: true, act: () => Promise.reject(new Error("a file has no back, forward or reload")), drive, read, look: () => lookAt(frame.current) });
    return () => {
      off();
      window.removeEventListener("message", on);
      clearTimeout(still);
      // Another page, or this one loaded again: the refs of the last read are gone.
      useStore.getState().setWebPage(path, null);
    };
  }, [frame, path, doc, names]);
}
