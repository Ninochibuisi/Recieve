/** Two paths merging into one: many coins in, one payout out. */
export function RecieveMark({ size = 20 }: { size?: number }) {
  return (
    <svg className="rc-mark" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d="M3.5 5.5c5 0 8.5 3.2 8.5 6.5M3.5 18.5c5 0 8.5-3.2 8.5-6.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M12 12h8.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="20.5" cy="12" r="1.6" fill="currentColor" />
    </svg>
  );
}
