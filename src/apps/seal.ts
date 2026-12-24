// Before the first app is drawn, the window gets the policy that says where a frame in it may go (framePolicy.ts).
import { boxLinkFor } from "../boxChat";
import { framePolicy } from "./framePolicy";

let done: Promise<void> | null = null;
/** Once per window; resolves when it holds. Without the box's address it waits: an app needs the box anyway. */
export function sealFrames(vault: string | null): Promise<void> {
  return (done ??= boxLinkFor(vault).then((link) => {
    if (!link) throw new Error("the box is not connected");
    const m = document.createElement("meta");
    m.httpEquiv = "Content-Security-Policy";
    m.content = framePolicy(link.url, location);
    document.head.append(m);
  }).catch((e) => { done = null; throw e; }));
}
