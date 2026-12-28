// The vault picker (app/vaults), moved unchanged from the title bar's src/VaultPicker.tsx: the vault folders, a
// check on the open one, a row's ⋯ (or right-click) for Rename / Delete (each only where it can succeed), New vault. What it does
// is in ./model.ts, shared with its offers (./index.tsx) and the fallback.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, FolderOpen, MoreHorizontal, Plus } from "lucide-react";
import { useStore } from "../../store";
import { masterPath, joinPath } from "../../master";
import { cn } from "../../lib/utils";
import {
  createVault,
  isOpenRow as isOpenRowOf,
  loadRows,
  removeRow,
  renameRow,
  setPickerOpen,
  switchTo,
  usePicker,
  type FolderRow,
} from "./model";

export function Picker() {
  const vaultPath = useStore((s) => s.vaultPath);
  const isOpen = usePicker((s) => s.open);
  const rows = usePicker((s) => s.rows);
  const setOpen = setPickerOpen;
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ rel: string; left: number; top: number } | null>(null);
  const [renaming, setRenaming] = useState<{ rel: string; value: string } | null>(null);
  const [deleting, setDeleting] = useState<FolderRow | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const actionRef = useRef<HTMLDivElement>(null);
  const actionTrigger = useRef<HTMLButtonElement | null>(null);
  const m = masterPath();

  const dismissActions = () => {
    setMenu(null);
    actionTrigger.current?.focus();
  };
  const showActions = (r: FolderRow, trigger: HTMLButtonElement) => {
    if (menu?.rel === r.rel) return dismissActions();
    actionTrigger.current = trigger;
    const parent = ref.current?.querySelector('[data-el="vault-picker-menu"]')?.getBoundingClientRect();
    const row = trigger.getBoundingClientRect();
    if (!parent) return;
    // A separate body portal beside the picker, never inside its scrolling list.
    const width = 176;
    const rightFits = parent.right + width + 8 <= window.innerWidth;
    const leftFits = parent.left - width - 8 >= 8;
    const left = rightFits ? parent.right + 8 : leftFits ? parent.left - width - 8 : Math.max(8, Math.min(parent.left, window.innerWidth - width - 8));
    const top = rightFits || leftFits ? Math.max(8, Math.min(row.top, window.innerHeight - 120)) : parent.bottom + 8;
    setMenu({ rel: r.rel, left, top });
  };

  useEffect(() => {
    if (!menu) return;
    actionRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const dismiss = () => setMenu(null);
    window.addEventListener("resize", dismiss);
    return () => window.removeEventListener("resize", dismiss);
  }, [menu]);

  const load = () => {
    void loadRows().catch(() => {});
  };

  const close = () => {
    setOpen(false);
    setNaming(false);
    setName("");
    setErr(null);
    setMenu(null);
    setRenaming(null);
    setDeleting(null);
  };

  useEffect(() => {
    if (!isOpen) return;
    load();
    const onDown = (e: MouseEvent) => {
      if (actionRef.current?.contains(e.target as Node)) return;
      if (ref.current && !ref.current.contains(e.target as Node)) close();
      else if (!actionTrigger.current?.contains(e.target as Node)) setMenu(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("vc-projects-changed", load);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("vc-projects-changed", load);
    };
  }, [isOpen, vaultPath, m]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (menu || renaming || deleting) {
        if (menu) dismissActions();
        setRenaming(null);
        setDeleting(null);
      } else {
        const inside = ref.current?.contains(document.activeElement); // opened by a click, the cursor never left the note
        close();
        if (inside) ref.current?.querySelector<HTMLButtonElement>('[data-el="vault-picker"]')?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, menu, renaming, deleting]);

  const pick = async (r: FolderRow) => {
    close();
    await switchTo(r);
  };
  const create = async () => {
    const r = await createVault(name);
    if (!r.ok) return setErr(r.error);
    close();
  };
  const act = async (fn: () => Promise<{ ok: true } | { ok: false; error: string }>): Promise<boolean> => {
    setBusy(true);
    const r = await fn();
    setBusy(false);
    setErr(r.ok ? null : r.error);
    return r.ok;
  };
  const rename = async (r: FolderRow, to: string) => {
    const want = to.trim();
    setRenaming(null);
    if (!want || want === r.name) return;
    await act(() => renameRow(r, want));
  };
  const remove = async (r: FolderRow, folderToo: boolean) => {
    if (await act(() => removeRow(r, folderToo))) setDeleting(null);
  };

  const isOpenRow = (r: FolderRow) => isOpenRowOf(r, vaultPath, m);
  const vaultName = vaultPath ? vaultPath.split("/").filter(Boolean).pop() : null;
  const list = rows;
  const rowCls = "group relative w-full h-7 pl-2.5 pr-1 flex items-center gap-2 rounded text-[12px] text-left hover:bg-accent/60";
  const item = "w-full text-left px-3 py-1 hover:bg-accent disabled:opacity-50";

  return (
    <div className="relative" ref={ref}>
      <button data-offer="app/vaults.openMenu"
        onClick={() => (isOpen ? close() : setOpen(true))}
        data-el="vault-picker"
        className="h-7 flex items-center gap-1.5 px-2 rounded hover:bg-titlebar-hover text-[12px] text-titlebar-foreground"
        title="Change vault"
        aria-expanded={isOpen}
      >
        <FolderOpen className="h-3.5 w-3.5 opacity-80" />
        <span className="max-w-[220px] truncate">{vaultName ?? "Open folder"}</span>
      </button>
      {isOpen && (
        <div data-el="vault-picker-menu" className="absolute left-0 top-8 z-50 w-72 rounded-md border border-border bg-popover text-popover-foreground shadow-lg p-1">
          {!m && (
            <div className="px-2.5 pt-1 pb-1.5 text-[11px] text-muted-foreground">Set the vault-chat folder in Settings to list your vaults here.</div>
          )}
          <div className="max-h-[60vh] overflow-auto" onScroll={() => setMenu(null)}>
            {m && !list.length && (
              <div className="px-2.5 py-2 text-[11.5px] text-muted-foreground">No vaults yet.</div>
            )}
            {list.map((r) =>
              renaming?.rel === r.rel ? (
                <div key={r.rel} className="px-1.5 py-1">
                  <input data-offer="app/vaults.rename"
                    autoFocus
                    data-el="picker-rename-input"
                    value={renaming.value}
                    onChange={(e) => setRenaming({ rel: r.rel, value: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void rename(r, renaming.value);
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setRenaming(null);
                      }
                    }}
                    onBlur={() => setRenaming(null)}
                    className="w-full h-7 px-2 rounded bg-background border border-border text-[12px] focus:outline-none focus:border-ring/40"
                  />
                </div>
              ) : (
                <div key={r.rel}>
                  <div
                    data-el="vault-picker-item"
                    data-path={m ? joinPath(m, r.rel) : r.rel}
                    data-rel={r.rel}
                    className={cn(rowCls, "cursor-pointer")}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      const trigger = e.currentTarget.querySelector<HTMLButtonElement>('[data-el="picker-row-menu"]');
                      if (trigger) showActions(r, trigger);
                    }}
                  >
                    <button data-offer="app/vaults.open" className="flex items-center gap-2 min-w-0 flex-1 h-full text-left" onClick={() => void pick(r)}>
                      <span className="w-3.5 shrink-0">
                        {isOpenRow(r) && <Check className="h-3.5 w-3.5 text-primary" />}
                      </span>
                      <span className="truncate">{r.name}</span>
                    </button>
                    {!!r.menu?.length && (
                      <button data-offer="app/vaults.openMenu"
                        data-el="picker-row-menu"
                        title="More"
                        aria-label={`Actions for ${r.name}`}
                        aria-haspopup="menu"
                        aria-expanded={menu?.rel === r.rel}
                        onClick={(e) => {
                          e.stopPropagation();
                          showActions(r, e.currentTarget);
                        }}
                        className="h-6 w-6 shrink-0 flex items-center justify-center rounded text-muted-foreground hover:text-foreground aria-expanded:text-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {menu?.rel === r.rel && createPortal(
                      <div
                        ref={actionRef}
                        role="menu"
                        aria-label={`Actions for ${r.name}`}
                        style={{ position: "fixed", left: menu.left, top: menu.top, width: 176 }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Escape" || e.key === "Tab") {
                            if (e.key === "Escape") e.preventDefault();
                            dismissActions();
                          }
                          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
                            e.preventDefault();
                            const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
                            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
                            const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (index + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
                            buttons[next]?.focus();
                          }
                        }}
                        data-el="picker-row-menu-list"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => e.stopPropagation()}
                        className="z-[60] py-1 rounded-md border border-border bg-popover text-popover-foreground shadow-md text-[12px]"
                      >
                        {r.menu?.includes("rename") && (
                          <button data-offer="app/vaults.rename" role="menuitem" data-el="picker-rename" className={item} onClick={() => (setMenu(null), setRenaming({ rel: r.rel, value: r.name }))}>
                            Rename
                          </button>
                        )}
                        {r.menu?.includes("delete") && (
                          <button data-offer="app/vaults.delete" role="menuitem" data-el="picker-delete" className={cn(item, "text-destructive")} onClick={() => (setMenu(null), setDeleting(r))}>
                            Delete
                          </button>
                        )}
                      </div>, document.body,
                    )}
                  </div>
                  {deleting?.rel === r.rel && (
                    <div data-el="picker-delete-confirm" className="mx-1 mb-1 mt-0.5 px-2.5 py-2 rounded-md border border-border bg-muted/40 text-[11.5px]">
                      {r.project ? (
                        <>
                          <div>
                            Delete project <span className="font-medium">{r.name}</span>? Git keeps a copy either way.
                          </div>
                          <div className="mt-1.5 flex flex-col gap-1">
                            <button data-offer="app/vaults.delete" data-el="picker-delete-conversation" disabled={busy} onClick={() => void remove(r, false)} className="min-h-6 py-1 px-2 rounded text-left leading-snug hover:bg-accent">
                              Remove the conversation, keep the folder
                            </button>
                            <button data-offer="app/vaults.delete" data-el="picker-delete-everything" disabled={busy} onClick={() => void remove(r, true)} className="min-h-6 py-1 px-2 rounded text-left leading-snug text-destructive hover:bg-accent">
                              Delete everything, the folder too
                            </button>
                          </div>
                        </>
                      ) : (
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            Delete <span className="font-medium">{r.name}</span>? Git keeps a copy.
                          </div>
                          <button data-offer="app/vaults.delete" data-el="picker-delete-yes" disabled={busy} onClick={() => void remove(r, true)} className="h-6 px-2.5 rounded text-destructive hover:bg-accent">
                            Delete
                          </button>
                        </div>
                      )}
                      <div className="mt-1 flex justify-end">
                        <button data-offer="app/vaults.delete" data-el="picker-delete-cancel" disabled={busy} onClick={() => setDeleting(null)} className="h-6 px-2 rounded text-muted-foreground hover:bg-accent hover:text-foreground">
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ),
            )}
          </div>
          {m &&
            (naming ? (
              <div className="px-1.5 py-1">
                <input data-offer="app/vaults.create"
                  autoFocus
                  data-el="vault-picker-new-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && name.trim()) void create();
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setNaming(false);
                    }
                  }}
                  placeholder="New vault's name, then Enter"
                  className="w-full h-7 px-2 rounded bg-background border border-border text-[12px] focus:outline-none focus:border-ring/40"
                />
              </div>
            ) : (
              <button data-offer="app/vaults.create" data-el="vault-picker-new" className={cn(rowCls, "border-t border-border mt-1 pt-1")} onClick={() => setNaming(true)}>
                <Plus className="h-3.5 w-3.5 text-muted-foreground" />
                <span>New vault</span>
              </button>
            ))}
          {err && (
            <div className="px-2.5 py-1 text-[11px] text-destructive" data-el="picker-error">
              {err}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
