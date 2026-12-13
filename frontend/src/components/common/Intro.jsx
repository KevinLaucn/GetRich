export function Intro({ label, desc, children }) {
  return (
    <header className="intro">
      <div>
        <h1>{label}</h1>
        <p>{desc}</p>
      </div>
      {children}
    </header>
  );
}
