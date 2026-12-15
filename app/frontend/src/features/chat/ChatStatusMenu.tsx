import { ChevronDown, CircleCheck, Clock3, MessageCircle, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { chatStates } from './chat-state';
import type { ChatStateKey } from '@/lib/chat-record';

const options: Array<{ value: ChatStateKey; icon: LucideIcon }> = [
  { value: 'open', icon: MessageCircle },
  { value: 'pending', icon: Clock3 },
  { value: 'resolved', icon: CircleCheck },
];

export interface ChatStatusMenuProps {
  value: ChatStateKey;
  onChange: (value: ChatStateKey) => void;
}

export function ChatStatusMenu({ value, onChange }: ChatStatusMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={'更改会话状态：' + chatStates[value].name}
        render={<Button type="button" variant="outline" size="sm" className="group/chat-status" />}
      >
        {chatStates[value].name}
        <ChevronDown
          aria-hidden="true"
          className="motion-safe:transition-transform motion-safe:duration-(--motion-action-duration) motion-safe:ease-(--motion-glide-ease) group-aria-expanded/chat-status:rotate-180"
        />
      </DropdownMenuTrigger>
      <WorkspaceMenuContent align="end" aria-label="会话状态">
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next: string) => onChange(next as ChatStateKey)}
        >
          {options.map(({ value: id, icon }) => (
            <WorkspaceMenuItem
              key={id}
              kind="radio"
              rowId={id}
              value={id}
              label={chatStates[id].name}
              icon={icon}
            />
          ))}
        </DropdownMenuRadioGroup>
      </WorkspaceMenuContent>
    </DropdownMenu>
  );
}
