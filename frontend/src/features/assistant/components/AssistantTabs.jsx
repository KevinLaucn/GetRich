import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { useWorkspaceTabRail } from '@/components/common/WorkspaceTabs';
import { ContactRound, MessagesSquare } from 'lucide-react';
import { cn } from '@/lib/utils';

// Ported from Robot Fleet v1.0.0 PillTabs: same 36px track and sliding pill.
export function AssistantTabs({ value, onChange }) {
  const rail = useWorkspaceTabRail({
    value,
    appearance: 'assistant',
    className: 'flex h-9 shrink-0 items-center gap-0.5 rounded-full bg-(--assistant-bubble) p-0.5',
  });
  const options = [
    { value: 'contact', label: '联系人信息', icon: ContactRound },
    { value: 'chat', label: '招财 AI', icon: MessagesSquare },
  ];
  return (
    <RadioGroup {...rail.props} value={value} onValueChange={onChange} aria-label="助手视图">
      {rail.selected}
      {rail.hover}
      {options.map(({ value: key, label, icon: Icon }) => (
        <Radio.Root
          key={key}
          value={key}
          data-glide-row={key}
          className={cn(
            'relative flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-(--shell-ink)/40',
            value === key
              ? 'text-(--shell-ink)'
              : 'text-(--shell-ink-soft) hover:text-(--shell-ink)',
          )}
        >
          <Icon className="size-3.5" aria-hidden="true" />
          {label}
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}
