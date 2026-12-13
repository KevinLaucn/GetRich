// The page sits on six blurred colour fields rather than a flat surface, which
// is what makes the floating rail and the cut panel read as glass. Dark keeps
// them faint: stronger, the six hues mix to mud over a dark ground.
// customize: swap the hues, or drop this layer for a flat background.
const BLOBS = [
  { x: '720px', y: '700px', color: '--wash-cyan' },
  { x: '1240px', y: '700px', color: '--wash-red' },
  { x: '190px', y: '700px', color: '--wash-lime' },
  { x: '1250px', y: '300px', color: '--wash-yellow' },
  { x: '720px', y: '300px', color: '--wash-green' },
  { x: '180px', y: '300px', color: '--wash-violet' },
];

// Radial profile of a 300px disc under the design's Gaussian, sampled every
// 10%. A CSS blur() is a box approximation and drifts; a gradient does not.
const FALLOFF = [
  [0, 0.4362],
  [5, 0.4288],
  [10, 0.4075],
  [15, 0.3741],
  [20, 0.3319],
  [25, 0.2842],
  [30, 0.2349],
  [35, 0.1873],
  [40, 0.144],
  [45, 0.1067],
  [50, 0.0761],
  [55, 0.0523],
  [60, 0.0345],
  [65, 0.0219],
  [70, 0.0133],
  [75, 0.0078],
  [80, 0.0044],
  [85, 0.0024],
  [90, 0.0012],
  [95, 0.0006],
  [100, 0.0003],
];

const field = (rgb) =>
  `radial-gradient(circle 1200px at center, ${FALLOFF.map(
    ([stop, alpha]) => `rgba(var(${rgb}),${alpha}) ${stop}%`,
  ).join(', ')})`;

export function PageWash() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-0 h-[900px] opacity-(--shell-wash-opacity)"
    >
      {BLOBS.map((blob) => (
        <span
          key={blob.color}
          style={{
            left: blob.x,
            top: blob.y,
            backgroundImage: field(blob.color),
          }}
          className="absolute size-[2400px] -translate-x-1/2 -translate-y-1/2"
        />
      ))}
    </div>
  );
}
