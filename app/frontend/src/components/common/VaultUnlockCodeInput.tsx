import { useState, type Ref } from 'react';
import { cn } from '@/lib/utils';

/** ReUI-style segmented input with one accessible, masked numeric field.
 * It supports paste and keyboard selection without creating six password fields.
 */
export function VaultUnlockCodeInput({ ref, id, label, value, onChange, disabled = false }: {
  ref?: Ref<HTMLInputElement>;
  id: string; label: string; value: string; onChange: (value: string) => void; disabled?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  return <div className="relative grid w-full max-w-[17rem] grid-cols-6 gap-1.5">
    <input ref={ref} id={id} aria-label={label} type="password" inputMode="numeric" pattern="[0-9]{6}"
      autoComplete="off" spellCheck={false} maxLength={6} value={value} disabled={disabled}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      onChange={event => onChange(event.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
      className="absolute inset-0 z-10 h-full w-full cursor-text opacity-0 disabled:cursor-not-allowed"/>
    {Array.from({ length: 6 }, (_, index) => <span aria-hidden="true" key={index}
      className={cn('flex aspect-square min-w-0 items-center justify-center rounded-md border border-input bg-background text-lg',
        focused && index === Math.min(value.length, 5) && 'border-ring ring-2 ring-ring/30',
        disabled && 'opacity-50')}>
      {value[index] ? <span className="size-2 rounded-full bg-foreground" /> : null}
    </span>)}
  </div>;
}
