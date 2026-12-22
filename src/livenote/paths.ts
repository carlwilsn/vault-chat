// Where a name written in a `.vc` note points. The words live one folder down (Name.vc/note.md), but Carl thinks of the
// note as a file in its folder, and so does its Python (that folder is its working directory):
//   assets/…, results/…   inside the note itself (pasted images, charts)
//   ../x                  as written from note.md, so another editor opening note.md finds it too
//   /x                    from the vault's root
//   anything else         beside the note
import { isVc, vcRoot } from "./blocks";

export function vcResolve(noteText: string, rel: string, vault: string | null): string {
  const r = rel.replace(/\\/g, "/");
  const root = vcRoot(noteText).replace(/\\/g, "/");
  if (/^[a-zA-Z]:\//.test(r)) return r;
  if (r.startsWith("/")) return vault && !r.startsWith(vault.replace(/\\/g, "/") + "/") ? join(vault.replace(/\\/g, "/"), r.slice(1)) : r;
  if (!isVc(noteText)) return join(root.slice(0, root.lastIndexOf("/")), r); // an ordinary note: the standard rule
  if (/^(\.\/)?(assets|results)\//.test(r) || r.startsWith("../")) return join(root, r);
  return join(root.slice(0, root.lastIndexOf("/")), r);
}
function join(base: string, rel: string): string {
  const out = base.split("/");
  for (const p of rel.split("/")) {
    if (p === "..") out.pop();
    else if (p && p !== ".") out.push(p);
  }
  return out.join("/");
}
