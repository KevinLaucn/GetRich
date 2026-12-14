// Reuse the existing app-shell brand slot across desktop, mobile and sign-in.
import logo from '@/assets/brand/getrich-logo-round.png';

export function ReuiGlyph({ className }) {
  return <img alt="搞钱办" className={`rounded-full object-cover ${className ?? ''}`} src={logo} />;
}
