// An app's page can load nothing from outside, but a frame can still send ITSELF to an address, and an address can carry
// words out. Its own policy cannot stop that; the policy of the window around it can. So before the first app is drawn the
// window says where any frame in it may go: here, the page's own data, and Carl's tailnet (the box's dev servers and apps'
// programs). A public web page is not a frame but a view of the shell's own (src/webView.ts), so it is not concerned.
/** The policy, given the box's address and the window's own. */
export function framePolicy(box: string | null, here: { protocol: string; hostname: string }): string {
  const ok = ["'self'", "about:", "blob:", "data:", "asset:", "tauri:", "http://asset.localhost", "https://asset.localhost", "http://tauri.localhost", "https://tauri.localhost"];
  if (/^https?:$/.test(here.protocol)) ok.push(`${here.protocol}//${here.hostname}:*`);
  try {
    const h = new URL(box!).hostname, net = /^[\w-]+\.([\w-]+\.ts\.net)$/.exec(h)?.[1];
    ok.push(net ? `https://*.${net}:*` : `https://${h}:*`);
  } catch { /* no box yet */ }
  return `frame-src ${ok.join(" ")}`;
}
