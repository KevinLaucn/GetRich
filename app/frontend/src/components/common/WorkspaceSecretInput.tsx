import { useEffect, useState, type ChangeEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { workspaceFieldSurface } from './WorkspaceField';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';

export interface WorkspaceSecretInputProps {
  id: string;
  label?: string;
  name?: string;
  autoComplete?: string;
  value: string;
  placeholder?: string;
  saved?: boolean;
  revealed?: string | null;
  revealBusy?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  appearance?: 'default' | 'surface';
  /** A provider may own a single timed reveal across multiple drafts. */
  draftVisibility?: { visible: boolean; toggle: () => void };
  onChange: (value: string) => void;
  onToggleReveal?: () => void;
  onClearReveal?: () => void;
  onCancelReveal?: () => void;
}

/**
 * 集成服务密钥输入框（全局复用 Zernio 规范）：
 * 右侧眼睛图标始终显示；未保存时切换当前输入的明/密文，已保存且输入为空时触发后端安全回显。
 */
export function WorkspaceSecretInput({
  id,
  label = '密钥',
  name = id,
  autoComplete = 'new-password',
  value,
  placeholder,
  saved = false,
  revealed = null,
  revealBusy = false,
  disabled = false,
  readOnly = false,
  required = false,
  appearance = 'default',
  draftVisibility,
  onChange,
  onToggleReveal,
  onClearReveal,
  onCancelReveal,
}: WorkspaceSecretInputProps) {
  const [draftVisible, setDraftVisible] = useState(false);
  const hasSavedReveal = revealed !== null;
  const hasDraft = value.length > 0;
  const visible = hasSavedReveal || ((draftVisibility?.visible ?? draftVisible) && hasDraft);
  const canToggle = hasDraft || (saved && Boolean(onToggleReveal));
  const canCancel = revealBusy && Boolean(onCancelReveal);

  useEffect(() => {
    if (!hasDraft && draftVisible) {
      setDraftVisible(false);
    }
  }, [hasDraft, draftVisible]);

  function handleToggle() {
    if (hasSavedReveal) {
      onToggleReveal?.();
      setDraftVisible(false);
      return;
    }
    if (hasDraft) {
      if (draftVisibility) {
        draftVisibility.toggle();
        return;
      }
      setDraftVisible((prev) => !prev);
      return;
    }
    if (saved && onToggleReveal) {
      onToggleReveal();
    }
  }

  return (
    <InputGroup className={appearance === 'surface' ? `${workspaceFieldSurface} [--input:var(--shell-line)]` : undefined}>
      <InputGroupInput
        id={id}
        name={name}
        type={visible ? 'text' : 'password'}
        autoComplete={autoComplete}
        spellCheck={false}
        data-lpignore="true"
        data-1p-ignore="true"
        value={hasSavedReveal ? revealed : value}
        readOnly={readOnly || hasSavedReveal}
        disabled={disabled}
        required={required}
        placeholder={placeholder}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          if (hasSavedReveal || revealBusy) onClearReveal?.();
          onChange(event.target.value);
        }}
      />
      <InputGroupAddon align="inline-end" className="has-[>button]:mr-0">
        <InputGroupButton
          type="button"
          size="icon-xs"
          aria-label={canCancel ? `取消显示${label}` : visible ? `隐藏${label}` : `显示${label}`}
          aria-pressed={visible}
          aria-busy={revealBusy}
          disabled={disabled || (revealBusy ? !canCancel : !visible && !canToggle)}
          onClick={canCancel ? onCancelReveal : handleToggle}
        >
          {visible || canCancel ? <EyeOff aria-hidden="true" className="size-3.5" /> : <Eye aria-hidden="true" className="size-3.5" />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}
