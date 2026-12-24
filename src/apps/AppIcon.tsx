/** An app's icon: its page's own line drawing, or a plain window. */
export function AppIcon({ icon, className }: { icon?: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d={icon ?? "M4 5h16v14H4z M4 9.5h16"} />
    </svg>
  );
}
