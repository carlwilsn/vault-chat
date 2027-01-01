/** An app's icon: its page's own line drawing (another program's: its picture, a data: address), or a plain window. */
export function AppIcon({ icon, className }: { icon?: string; className?: string }) {
  if (icon?.startsWith("data:")) return <img src={icon} alt="" className={className} draggable={false} />;
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d={icon ?? "M4 5h16v14H4z M4 9.5h16"} />
    </svg>
  );
}
