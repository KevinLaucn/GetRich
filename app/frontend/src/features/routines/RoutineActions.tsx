import { useState } from 'react';
import { Copy, Play } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Modal } from '@/components/common/Modal';
import { WorkspaceTextarea, WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import type { RoutineKey, RoutineRecord, RoutineRun } from '@/generated/api/types.gen';
import { createUuid } from '@/lib/id';
import { getMemoryCacheScope } from '@/lib/query-client';
import { rotateRoutineKey, routineError, startRoutine, webhookUrl } from '@/services/routines';
import { refreshRoutines } from './useRoutines';
import { externalActionNames, sourceFields } from './studio/catalog';

export type RoutineAction = { kind: 'run' | 'webhook'; rule: RoutineRecord };

async function copy(value: string, scope: string) {
  if (scope !== getMemoryCacheScope()) return;
  try {
    await navigator.clipboard.writeText(value);
    if (scope !== getMemoryCacheScope()) return;
    notify.success({ title: '已复制' });
  } catch {
    if (scope !== getMemoryCacheScope()) return;
    notify.error({ title: '复制失败，请手动复制' });
  }
}

export function RoutineActions({
  action,
  onClose,
  onRun,
}: {
  action: RoutineAction;
  onClose: () => void;
  onRun: (run: RoutineRun) => void;
}) {
  const { rule, kind } = action;
  const [requestId, setRequestId] = useState(() => createUuid());
  const [sample, setSample] = useState('{}');
  const [key, setKey] = useState<RoutineKey>();
  const [busy, setBusy] = useState(false);
  const path = key?.path ?? rule.webhookPath;
  const endpoint = path ? webhookUrl(path) : '';
  const manual = kind === 'run';
  const blocked = manual && rule.publishedActions.includes('reply_chat');
  const effects = externalActionNames(rule.publishedActions);
  const trigger = rule.publishedTrigger;
  const scope = getMemoryCacheScope();
  async function submit() {
    if (blocked || busy || scope !== getMemoryCacheScope()) return;
    setBusy(true);
    try {
      if (manual) {
        const run = await startRoutine(rule.id, {
          requestId,
          sample,
          publishedRevision: rule.publishedRevision,
        });
        if (scope !== getMemoryCacheScope()) return;
        onRun(run);
      } else {
        // Keep the one-time secret out of the shared QueryClient and browser storage.
        const result = await rotateRoutineKey(rule.id);
        if (scope !== getMemoryCacheScope()) return;
        setKey(result);
      }
      refreshRoutines(scope);
    } catch (error) {
      if (scope !== getMemoryCacheScope()) return;
      notify.error({
        title: routineError(
          error,
          manual ? '未能确认本次运行，请检查记录后重试' : '密钥生成失败，请重试',
        ),
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={
        <>
          {manual ? '立即运行' : '接收 Webhook'} · {rule.name}
        </>
      }
      width="wide"
      close={onClose}
      dismissDisabled={busy}
      footer={
        <DialogFooter>
          <Button disabled={busy} variant="outline" onClick={onClose}>
            {key ? '关闭' : '取消'}
          </Button>
          {!key && !blocked && (
            <Button
              disabled={busy}
              variant={!manual && rule.hasKey ? 'destructive' : 'default'}
              onClick={() => void submit()}
            >
              {busy ? <Spinner /> : manual && <Play aria-hidden="true" />}
              {manual ? '确认运行' : rule.hasKey ? '重新生成密钥' : '生成签名密钥'}
            </Button>
          )}
        </DialogFooter>
      }
    >
      {blocked ? (
        <p>仅能回复触发本次运行的原会话，无法手动运行。请在画布中试运行。</p>
      ) : manual ? (
        <div className="space-y-3">
          <p>
            确认后将执行最新发布的版本，草稿不会生效。只有执行到「创建待办」步骤才会新增正式待办。
          </p>
          {effects && (
            <p className="text-destructive">
              这次运行可能实际执行「{effects}」。请先核对目标和输入。仅需预览时，请在画布中试运行。
            </p>
          )}
          {(trigger?.kind === 'mail' || trigger?.kind === 'chat') && (
            <p className="text-xs text-muted-foreground">
              手动运行只使用下方输入，不会读取实际{trigger.kind === 'mail' ? '邮件' : '聊天消息'}
              。可用字段为 {sourceFields(trigger)}。
            </p>
          )}
          <label className="block space-y-2">
            <span>输入数据（JSON 对象）</span>
            <WorkspaceTextarea
              rows={6}
              value={sample}
              disabled={busy}
              spellCheck={false}
              onChange={(event) => {
                setSample(event.target.value);
                setRequestId(createUuid());
              }}
            />
          </label>
        </div>
      ) : (
        <div className="min-w-0 space-y-4">
          {endpoint && (
            <div className="space-y-2">
              <label htmlFor="routine-endpoint">POST 接收地址</label>
              <div className="flex items-center gap-2">
                <WorkspaceInput id="routine-endpoint" value={endpoint} readOnly />
                <Button variant="outline" size="sm" onClick={() => void copy(endpoint, scope)}>
                  <Copy />
                  复制地址
                </Button>
              </div>
            </div>
          )}
          {key ? (
            <div className="space-y-2">
              <label htmlFor="routine-secret">签名密钥，仅显示一次，请妥善保存</label>
              <div className="flex items-center gap-2">
                <WorkspaceSecretInput
                  id="routine-secret"
                  value={key.secret}
                  readOnly
                  onChange={() => {}}
                />
                <Button variant="outline" size="sm" onClick={() => void copy(key.secret, scope)}>
                  <Copy />
                  复制密钥
                </Button>
              </div>
            </div>
          ) : rule.hasKey ? (
            <p className="text-destructive">重新生成后旧密钥将立即失效，请同步更新发送端。</p>
          ) : (
            <p>先生成签名密钥，再将地址和密钥配置到发送端。</p>
          )}
          <p className="text-xs text-muted-foreground">
            使用 Standard Webhooks 签名。每次推送需携带 webhook-id、webhook-timestamp 和
            webhook-signature 请求头。
          </p>
        </div>
      )}
    </Modal>
  );
}
