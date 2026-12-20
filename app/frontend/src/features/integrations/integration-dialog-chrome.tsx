import { useEffect, useState, type ChangeEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { IconTile } from '@/components/reui/icon-tile';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { IntegrationBrand } from './IntegrationBrand';

export const integrationDialogFooter =
  'workspace-card-surface flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-(--color-divider) px-5 py-3';

export function IntegrationDialogIdentity({ id, name, purpose, badge }: {
  id: string;
  name: string;
  purpose?: string;
  badge?: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <IconTile variant="outline" className={undefined} render={undefined}>
        <IntegrationBrand id={id} compact />
      </IconTile>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium">{name}</span>
        {purpose && <span className="text-xs text-muted-foreground">{purpose}</span>}
      </div>
      {badge && <Badge variant="outline" size={undefined} radius={undefined} render={undefined} className="shrink-0">{badge}</Badge>}
    </div>
  );
}

export interface IntegrationSecretInputProps {
  id: string;
  label?: string;
  value: string;
  placeholder?: string;
  saved?: boolean;
  revealed?: string | null;
  revealBusy?: boolean;
  disabled?: boolean;
  required?: boolean;
  onChange: (value: string) => void;
  onToggleReveal?: () => void;
  onClearReveal?: () => void;
}

/**
 * 集成服务密钥输入框（全局复用 Zernio 规范）：
 * 右侧眼睛图标始终显示；未保存时切换当前输入的明/密文，已保存且输入为空时触发后端安全回显。
 */
export function IntegrationSecretInput({
  id,
  label = '密钥',
  value,
  placeholder,
  saved = false,
  revealed = null,
  revealBusy = false,
  disabled = false,
  required = false,
  onChange,
  onToggleReveal,
  onClearReveal,
}: IntegrationSecretInputProps) {
  const [draftVisible, setDraftVisible] = useState(false);
  const hasSavedReveal = revealed !== null;
  const hasDraft = value.length > 0;
  const visible = hasSavedReveal || (draftVisible && hasDraft);
  const canToggle = hasDraft || (saved && Boolean(onToggleReveal));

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
      setDraftVisible((prev) => !prev);
      return;
    }
    if (saved && onToggleReveal) {
      onToggleReveal();
    }
  }

  return (
    <InputGroup>
      <InputGroupInput
        id={id}
        name={id}
        type={visible ? 'text' : 'password'}
        autoComplete="new-password"
        spellCheck={false}
        data-lpignore="true"
        data-1p-ignore="true"
        value={hasSavedReveal ? revealed : value}
        readOnly={hasSavedReveal}
        disabled={disabled}
        required={required}
        placeholder={placeholder}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          if (hasSavedReveal) onClearReveal?.();
          onChange(event.target.value);
        }}
      />
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          type="button"
          size="icon-xs"
          aria-label={visible ? `隐藏${label}` : `显示${label}`}
          aria-pressed={visible}
          aria-busy={revealBusy}
          disabled={disabled || revealBusy || (!visible && !canToggle)}
          onClick={handleToggle}
        >
          {visible ? <EyeOff aria-hidden="true" className="size-3.5" /> : <Eye aria-hidden="true" className="size-3.5" />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}
