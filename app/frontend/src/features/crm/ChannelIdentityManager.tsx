import { Spinner } from '@/components/ui/spinner';
import { useId, useState, type FormEvent } from 'react';
import { Plus, Star, Trash2, AlertTriangle } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { DialogFooter } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/reui/badge';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { getCrmChannelMeta } from './crm-channels';
import { linkExampleContact, updateExampleIdentity } from '@/services/contact-identity';
import {
  contactIdentitiesForRecord,
  type CrmChannelIdentity,
  type CrmRecord,
} from './crm-browser-store';
import {
  addCrmIdentityApi,
  lookupCrmIdentityApi,
  removeCrmIdentityApi,
  setPrimaryCrmIdentityApi,
} from '@/services/crm';
import type { CrmIdentityConflictCandidate } from '@/generated/api/types.gen';

export interface ChannelIdentityManagerProps {
  record: CrmRecord;
  isServerBacked: boolean;
  example: boolean;
  onUpdated: () => void;
  close: () => void;
}

const CHANNEL_OPTIONS = [
  { value: 'email', label: '邮件' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'instagram', label: 'Instagram' },
  { value: 'facebook', label: 'Facebook' },
  { value: 'etsy', label: 'Etsy' },
  { value: 'web', label: '独立站' },
  { value: 'wechat', label: '微信' },
] as const;

export function ChannelIdentityManager({
  record,
  isServerBacked,
  example,
  onUpdated,
  close,
}: ChannelIdentityManagerProps) {
  const identities: CrmChannelIdentity[] = contactIdentitiesForRecord(record);
  const formId = useId();
  const [channel, setChannel] = useState<string>('email');
  const [externalValue, setExternalValue] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [isPrimary, setIsPrimary] = useState(false);
  const [conflicts, setConflicts] = useState<CrmIdentityConflictCandidate[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function checkConflicts(nextChannel: string, nextValue: string) {
    if (!isServerBacked || !nextValue.trim()) {
      setConflicts([]);
      return;
    }
    try {
      const lookup = await lookupCrmIdentityApi(nextChannel, nextValue.trim());
      setConflicts(lookup.matches.filter((m) => m.contactId !== record.id));
    } catch {
      setConflicts([]);
    }
  }

  async function handleAdd(event: FormEvent) {
    event.preventDefault();
    const val = externalValue.trim();
    if (!val) {
      setError('请输入渠道账号或联系方式');
      return;
    }
    if (!isServerBacked && !example) {
      setError('当前无法保存渠道账号');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const input = {
        channel,
        externalValue: val,
        displayName: displayName.trim() || undefined,
        isPrimary,
        linkSource: 'manual',
      };
      if (example) {
        linkExampleContact(input, record.name, record.id);
        setConflicts([]);
      } else {
        const res = await addCrmIdentityApi(record.id, input);
        setConflicts(res.conflicts);
      }
      setExternalValue('');
      setDisplayName('');
      setIsPrimary(false);
      onUpdated();
    } catch (err) {
      setError(
        err instanceof Error && err.message === 'identity_conflict'
          ? '此账号已关联客户，请核对联系方式。'
          : '添加渠道账号失败，请重试',
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(identityId: string) {
    if (!isServerBacked && !example) return;
    setBusy(true);
    setError('');
    try {
      if (example) updateExampleIdentity(record.id, identityId, 'remove');
      else await removeCrmIdentityApi(record.id, identityId);
      onUpdated();
    } catch {
      setError('解除关联失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function handleSetPrimary(identityId: string) {
    if (!isServerBacked && !example) return;
    setBusy(true);
    setError('');
    try {
      if (example) updateExampleIdentity(record.id, identityId, 'primary');
      else await setPrimaryCrmIdentityApi(record.id, identityId);
      onUpdated();
    } catch {
      setError('设置主联系方式失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="管理渠道账号"
      close={close}
      dismissDisabled={busy}
      footer={
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close} disabled={busy}>
            关闭
          </Button>
          <Button type="submit" form={formId} disabled={busy}>
            {busy ? <Spinner aria-hidden="true" /> : <Plus aria-hidden="true" />}
            添加渠道账号
          </Button>
        </DialogFooter>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground wrap-anywhere">
          解除与 {record.name} 的关联后，原邮件和会话仍会保留。
        </p>
        <div className="flex flex-col gap-2">
          {identities.length === 0 ? (
            <p className="text-sm text-muted-foreground">暂无渠道账号。</p>
          ) : (
            identities.map((ident) => {
              const meta = getCrmChannelMeta(ident.channel);
              const Icon = meta.icon;
              return (
                <div
                  key={ident.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/70 px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-muted-foreground">
                          {meta.name}
                        </span>
                        {ident.isPrimary && (
                          <Badge variant="primary-light" size="sm">
                            主联系方式
                          </Badge>
                        )}
                      </div>
                      <p className="truncate text-sm font-medium">
                        {ident.identityScope && ident.displayName
                          ? ident.displayName
                          : ident.externalValue}
                      </p>
                    </div>
                  </div>
                  {(isServerBacked || example) && !ident.id.startsWith('derived-') && (
                    <div className="flex shrink-0 items-center gap-1">
                      {!ident.isPrimary && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label="设为主联系方式"
                          disabled={busy}
                          onClick={() => handleSetPrimary(ident.id)}
                        >
                          <Star className="size-3.5" />
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="解除关联"
                        disabled={busy}
                        onClick={() => handleRemove(ident.id)}
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <form
          id={formId}
          onSubmit={handleAdd}
          className="flex flex-col gap-3 border-t border-border/60 pt-3"
        >
          <FieldGroup>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="identity-channel">渠道类型</FieldLabel>
                <Select
                  value={channel}
                  onValueChange={(next: string) => {
                    setChannel(next);
                    void checkConflicts(next, externalValue);
                  }}
                >
                  <SelectTrigger id="identity-channel">
                    <SelectValue>
                      {CHANNEL_OPTIONS.find((o) => o.value === channel)?.label ?? channel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {CHANNEL_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="identity-value">账号 / 联系方式 *</FieldLabel>
                <WorkspaceInput
                  id="identity-value"
                  value={externalValue}
                  onChange={(e) => setExternalValue(e.target.value)}
                  onBlur={() => void checkConflicts(channel, externalValue)}
                  placeholder="邮箱、@handle 或手机号"
                />
              </Field>
            </div>
            {(channel === 'instagram' || channel === 'facebook') && (
              <p className="text-xs text-muted-foreground">
                手动录入的账号仅作联系方式。要查看私信往来，请在「联系方式」中点「关联」选择会话。
              </p>
            )}
            <Field>
              <FieldLabel htmlFor="identity-display">显示名称（可选）</FieldLabel>
              <WorkspaceInput
                id="identity-display"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="例如：采购部邮箱"
              />
            </Field>
          </FieldGroup>

          {conflicts.length > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <div>
                <p className="font-medium">检测到相同身份已关联至其他客户：</p>
                <p className="mt-0.5">
                  {conflicts.map((c) => c.name).join('、')}
                  。系统不会自动合并，请确认是否共享或先解除原关联。
                </p>
              </div>
            </div>
          )}

          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={isPrimary} onCheckedChange={setIsPrimary} />
            设为主联系方式
          </label>

          {error && <FieldError>{error}</FieldError>}
        </form>
      </div>
    </Modal>
  );
}
