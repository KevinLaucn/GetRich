// Brand monogram drawn at the design's 36x36 box, inked by its parent.
// customize: swap in your own glyph at the same viewBox.
export function ReuiGlyph({ className }) {
  return (
    <svg viewBox="0 0 36 36" fill="none" role="img" aria-label="搞钱办" className={className}>
      <text x="18" y="25" textAnchor="middle" fontSize="23" fontWeight="700" fill="currentColor">
        财
      </text>
    </svg>
  );
}
