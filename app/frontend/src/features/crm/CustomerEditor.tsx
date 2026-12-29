import { Spinner } from '@/components/ui/spinner';
import { useId, useState, type FormEvent } from 'react';
import { Modal } from '@/components/common/Modal';
import { DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Field, FieldGroup, FieldLabel, FieldError } from '@/components/ui/field';
import { WorkspaceInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  SelectGroup,
} from '@/components/ui/select';
import { useCRM } from './useCRM';
import { readCRM, saveCRM, type CrmRecord } from './crm-browser-store';
import { createCrmRecordApi, patchCrmRecordApi, type CrmDataProfile } from '@/services/crm';
import { createId } from '@/lib/id';

export interface CustomerEditorProps {
  type: 'contact' | 'company';
  existing?: CrmRecord | null;
  close: () => void;
  onCreated: (type: 'contact' | 'company', record?: CrmRecord) => void;
  storageKey: string | null;
  example: boolean;
  profile?: CrmDataProfile | null;
  accountEmail?: string;
  initialName?: string;
  initialContact?: string;
}

export function CustomerEditor({
  type,
  existing,
  close,
  onCreated,
  storageKey,
  example,
  profile,
  accountEmail,
  initialName,
  initialContact,
}: CustomerEditorProps) {
  const crm = useCRM(storageKey, profile, accountEmail, true);
  const formId = useId();
  const [openingRecord] = useState(() => existing);
  const availableSources = crm.sources.filter((source) => !source.inactive);
  const [selectedSourceId, setSourceId] = useState<string>();
  const sourceId =
    selectedSourceId ??
    existing?.sourceId ??
    availableSources.find((source) => source.code === 'manual' || source.name === '手动录入')?.id ??
    (!crm.isServerBacked ? availableSources[0]?.id : undefined) ??
    '';
  const [companyId, setCompanyId] = useState(existing?.companyId ?? 'none');
  const [levelId, setLevelId] = useState(existing?.levelId ?? 'none');
  const [saving, setSaving] = useState(false);
  const directoryUnavailable = crm.isError && !crm.sources.length;
  const [error, setError] = useState('');
  const title = type === 'company' ? '公司' : '联系人';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || crm.isLoading || directoryUnavailable) return;
    const data = new FormData(event.currentTarget);
    const name = String(data.get('name') ?? '').trim();
    if (!name) {
      setError('请输入名称');
      return;
    }
    const contactValue = String(data.get('contact') ?? '').trim();
    const noteValue = String(data.get('note') ?? '').trim();

    if (crm.isServerBacked) {
      if (
        (!existing || existing.sourceId !== sourceId) &&
        !availableSources.some((source) => source.id === sourceId)
      ) {
        setError('请先选择可用来源，或在「设置 → 联系人」添加来源');
        return;
      }
      if (levelId !== 'none' && !crm.levels.some((level) => level.id === levelId)) {
        setError('所选等级已不存在，请重新选择');
        return;
      }
      setSaving(true);
      try {
        const saved = existing
          ? await patchCrmRecordApi(type, existing.id, {
              name,
              contact: contactValue || null,
              companyId: type === 'contact' ? (companyId === 'none' ? null : companyId) : undefined,
              sourceId: existing.sourceId === sourceId ? undefined : sourceId,
              levelId: levelId === 'none' ? null : levelId,
              note: noteValue || null,
              expectedUpdatedAt: existing.updatedAt,
            })
          : await createCrmRecordApi({
              type,
              name,
              contact: contactValue || undefined,
              companyId: type === 'contact' && companyId !== 'none' ? companyId : undefined,
              sourceId,
              levelId: levelId === 'none' ? undefined : levelId,
              note: noteValue || undefined,
            });
        onCreated(type, saved);
        close();
      } catch (err: unknown) {
        const apiError = err as { code?: string; status?: number } | null;
        if (apiError?.code === 'source_inactive' || apiError?.code === 'invalid_source_id') {
          crm.retry?.();
          setError('所选来源已停用或已删除，请重新选择');
        } else if (apiError?.status === 409) {
          setError('客户资料已更新，请保留本次修改内容，关闭后重新打开');
        } else {
          setError('无法保存，请稍后重试');
        }
      } finally {
        setSaving(false);
      }
      return;
    }

    const current = readCRM(storageKey);
    const collection = type === 'company' ? 'companies' : 'contacts';
    const snapshotAtOpen = openingRecord;
    const latest = snapshotAtOpen
      ? current[collection].find((item) => item.id === snapshotAtOpen.id)
      : undefined;
    // The form retains its opening values while other tabs can update the store.
    const fields = ['name', 'contact', 'note', 'sourceId', 'levelId', 'companyId'];
    if (snapshotAtOpen && (!latest || fields.some((key) => latest[key] !== snapshotAtOpen[key]))) {
      setError('客户资料已更新，请保留本次修改内容，关闭后重新打开');
      return;
    }
    if (!current.sources.some((source) => source.id === sourceId)) {
      setError('请先在「设置 → 联系人」添加来源');
      return;
    }
    if (levelId !== 'none' && !current.levels.some((level) => level.id === levelId)) {
      setError('所选等级已不存在，请重新选择');
      return;
    }
    const record: CrmRecord = {
      ...latest,
      id: existing?.id ?? createId(type),
      type,
      name,
      contact: contactValue,
      note: noteValue,
      sourceId,
      levelId: levelId === 'none' ? null : levelId,
      companyId: companyId === 'none' ? null : companyId,
      status: latest?.status ?? '潜在客户',
    };
    try {
      saveCRM(
        {
          ...current,
          [collection]: existing
            ? current[collection].map((item) => (item.id === existing.id ? record : item))
            : [...current[collection], record],
        },
        storageKey,
      );
      onCreated(type, record);
      close();
    } catch {
      setError('无法保存，请检查浏览器存储是否可用');
    }
  }
  return (
    <Modal
      title={`${existing ? '编辑' : '新建'}${title}`}
      close={close}
      dismissDisabled={saving}
      footer={
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close} disabled={saving}>
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={saving || crm.isLoading || directoryUnavailable}
          >
            {saving ? (
              <>
                <Spinner aria-hidden="true" />
                保存中…
              </>
            ) : (
              `保存${title}`
            )}
          </Button>
        </DialogFooter>
      }
    >
      <form id={formId} onSubmit={submit} className="flex flex-col gap-4">
        {(example || !crm.isServerBacked) && (
          <p className="text-xs text-muted-foreground">
            {example ? '保存到示例客户资料。' : '保存到当前浏览器的客户资料。'}
          </p>
        )}
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="customer-name">{title}名称 *</FieldLabel>
            <WorkspaceInput
              id="customer-name"
              name="name"
              required
              maxLength={120}
              defaultValue={existing?.name ?? initialName ?? ''}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="customer-contact">联系方式</FieldLabel>
            <WorkspaceInput
              id="customer-contact"
              name="contact"
              maxLength={200}
              placeholder="邮箱、电话或社交账号"
              defaultValue={existing?.contact ?? initialContact ?? ''}
            />
          </Field>
          {type === 'contact' && (
            <Field>
              <FieldLabel htmlFor="customer-company">所属公司</FieldLabel>
              {crm.isLoading ? (
                <Skeleton className="h-9 w-full" />
              ) : (
                <Select value={companyId} onValueChange={setCompanyId}>
                  <SelectTrigger id="customer-company">
                    <SelectValue>
                      {companyId === 'none'
                        ? '无所属公司'
                        : crm.companies.find((company) => company.id === companyId)?.name}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="none">无所属公司</SelectItem>
                      {crm.companies.map((company) => (
                        <SelectItem key={company.id} value={company.id}>
                          {company.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="customer-source">来源 *</FieldLabel>
            {crm.isLoading ? (
              <Skeleton className="h-9 w-full" />
            ) : (
              <Select value={sourceId} onValueChange={setSourceId}>
                <SelectTrigger id="customer-source">
                  <SelectValue>
                    {crm.sources.find((source) => source.id === sourceId)?.name ?? '请选择来源'}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {availableSources.map((source) => (
                      <SelectItem key={source.id} value={source.id}>
                        {source.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            )}
          </Field>
          {(crm.isLoading || crm.levels.length > 0) && (
            <Field>
              <FieldLabel htmlFor="customer-level">客户等级</FieldLabel>
              {crm.isLoading ? (
                <Skeleton className="h-9 w-full" />
              ) : (
                <Select value={levelId} onValueChange={setLevelId}>
                  <SelectTrigger id="customer-level">
                    <SelectValue>
                      {crm.levels.find((level) => level.id === levelId)?.name ?? '未设置'}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="none">未设置</SelectItem>
                      {crm.levels.map((level) => (
                        <SelectItem key={level.id} value={level.id}>
                          {level.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="customer-note">备注</FieldLabel>
            <WorkspaceTextarea
              id="customer-note"
              name="note"
              maxLength={2000}
              defaultValue={existing?.note}
            />
          </Field>
        </FieldGroup>
        {directoryUnavailable && <FieldError>暂时无法加载客户来源，请稍后重新打开。</FieldError>}
        {error && <FieldError>{error}</FieldError>}
      </form>
    </Modal>
  );
}
