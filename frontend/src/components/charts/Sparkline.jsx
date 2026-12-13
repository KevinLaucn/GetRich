export function Sparkline({ kind = 0 }) {
  const paths = [
    '2,30 10,26 17,30 25,18 33,22 41,11 49,14 59,3',
    '2,28 10,28 10,16 18,16 18,30 26,30 26,10 34,10 34,25 42,25 42,12 50,12 50,6 59,6',
    '2,28 10,26 18,22 26,25 34,15 42,16 50,11 59,4',
    '2,30 10,23 17,24 25,14 34,18 42,9 51,13 59,2',
  ];
  return (
    <svg className="spark" viewBox="0 0 62 35" aria-hidden="true">
      <polyline
        points={paths[kind]}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}
