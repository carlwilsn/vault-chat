// A tile with another program's window in it, live, to look at only (./live.ts): its row has the window's icon and name.
import { useEffect, useRef, useState } from "react";
import { AppRow } from "../apps/AppRow";
import { useStore } from "../store";
import { useFileTile } from "../TileTitle";
import { windowOf } from "./address";
import { followWindow, type Seen } from "./live";

export function WindowTile({ paneId, file }: { paneId?: string; file: string }) {
  const tile = useFileTile(paneId);
  const active = useStore((s) => !paneId || s.activePaneId === paneId);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [seen, setSeen] = useState<Seen>({ title: windowOf(file)?.title ?? "", line: null });
  useEffect(() => {
    const ref = windowOf(file);
    if (ref) return followWindow(canvas.current!, ref, (n) => setSeen((s) => (s.title === n.title && s.icon === n.icon && s.line === n.line ? s : n)));
    setSeen({ title: "", line: "That window is closed." });
  }, [file]);
  return (
    <div data-offer="box:workspace.focus" className={`relative h-full flex flex-col bg-background ${paneId && active ? "ring-1 ring-primary/40 ring-inset" : ""}`}
      onClick={() => paneId && !active && useStore.getState().setActivePane(paneId)}
      data-look-pane={paneId ?? "main"} data-file={file} data-window-tile="" data-active={active ? "true" : "false"}>
      {tile && <AppRow tile={tile} native={false} name={seen.title} icon={seen.icon} />}
      <div className="relative flex-1 min-h-0">
        <canvas ref={canvas} width={0} height={0} className={`absolute inset-0 h-full w-full object-contain ${seen.line ? "invisible" : ""}`} />
        {seen.line && <p className="absolute inset-0 flex items-center justify-center px-6 text-center text-[13px] text-muted-foreground" data-el="window-line">{seen.line}</p>}
      </div>
    </div>
  );
}
