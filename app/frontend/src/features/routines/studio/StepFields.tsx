import { useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronRight, Trash2 } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { TimePicker, TimePickerColumns, TimePickerPanel } from '@/components/reui/time-picker';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { DialogFooter } from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { RoutineNode, RoutineTrigger } from '@/generated/api/types.gen';
import { useDateTimeState } from '@/lib/datetime';
import { useChatConnections } from '@/hooks/useSocialInbox';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { readMailAccounts } from '@/services/integrations/mail';
import { TASK_PRIORITY_META, TASK_ACTION_TYPE_META } from '@/services/tasks';
import {
  actions,
  chatChannels,
  isExternalAction,
  operators,
  sourceFields,
  triggers,
  weekdays,
  type Choice,
} from './catalog';
import { actionIssue, newTrigger } from './graph';
import { TemplateField, templatePaths } from './TemplateField';

interface PickProps<K extends string> {
  catalog: Record<K, Choice>;
  selected?: K;
  allowReply?: boolean;
  onPick: (value: K) => void;
}

export function Choices<K extends RoutineTrigger['kind'] | RoutineNode['kind']>({
  catalog,
  selected,
  allowReply,
  onPick,
}: PickProps<K>) {
  return (
    <div className="grid min-w-0 gap-2 sm:grid-cols-2">
      {(Object.keys(catalog) as K[]).map((key) => {
        const { icon: Icon, title, description, tone } = catalog[key];
        const needsChat = key === 'reply_chat' && !allowReply;
        return (
          <Button
            key={key}
            disabled={needsChat}
            variant={selected === key ? 'secondary' : 'outline'}
            className="h-auto min-w-0 justify-start gap-3 py-3 text-left whitespace-normal"
            onClick={() => onPick(key)}
            aria-pressed={selected === undefined ? undefined : key === selected}
          >
            <Icon className={'size-5 ' + tone} aria-hidden />
            <span className="grid min-w-0 flex-1 gap-1">
              <span>{title}</span>
              <span className="text-xs font-normal text-muted-foreground">
                {needsChat ? '仅适用于收到聊天消息' : description}
              </span>
            </span>
            {key === selected ? <Check /> : selected === undefined && <ChevronRight />}
          </Button>
        );
      })}
    </div>
  );
}

function Options<K extends string>({
  label,
  value,
  items,
  onSelect,
  placeholder,
}: {
  label: string;
  value: K | null;
  items: Record<K, string | { label: string }>;
  onSelect: (value: K) => void;
  placeholder?: string;
}) {
  const options = (Object.keys(items) as K[]).map((key) => {
    const item = items[key];
    return { value: key, label: typeof item === 'string' ? item : item.label };
  });
  return (
    <div className="grid min-w-0 gap-1.5">
      {label}
      <Select
        items={options}
        value={value}
        onValueChange={(next: K | null) => {
          if (next) onSelect(next);
        }}
      >
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((opt) => (
            <SelectItem key={opt.value} value={opt.value}>
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function useRoutineMailboxes(enabled: boolean) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  return useQuery({
    queryKey: ['routines', 'mailSources', scope],
    enabled,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const directory = await readMailAccounts(signal);
      return directory.accounts
        .filter((account) => !account.authStatus || account.authStatus === 'active')
        .map(({ id, email, canWrite, provider }) => ({
          id,
          email,
          sendable: provider === 'google' && canWrite === true,
        }));
    },
  });
}

export function IncomingFields({
  trigger,
  onChange,
}: {
  trigger: RoutineTrigger;
  onChange: (trigger: RoutineTrigger) => void;
}) {
  const isChat = trigger.kind === 'chat';
  const chat = useChatConnections(isChat, false);
  const mail = useRoutineMailboxes(!isChat);
  const sources = isChat
    ? chat.connections
        .filter(
          (c) =>
            c.enabled &&
            c.authorizationState === 'authorized' &&
            (!trigger.channel || c.channel === trigger.channel),
        )
        .map((c) => [c.connectionId, c.displayName + ' · ' + chatChannels[c.channel]] as const)
    : (mail.data ?? []).map(({ id, email }) => [id, email] as const);
  const selected = trigger.sourceAccountId;
  const options: Record<string, string> = {
    all: isChat ? '全部匹配的账号' : '全部邮箱',
    ...Object.fromEntries(sources),
  };
  if (selected && !Object.hasOwn(options, selected)) options[selected] = '原账号暂不可用';
  const loading = isChat ? chat.loading : mail.isPending;
  const error = isChat ? chat.error : mail.error;
  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {isChat && (
          <Options
            label="消息渠道"
            items={chatChannels}
            value={trigger.channel ?? 'all'}
            onSelect={(channel) =>
              onChange({
                ...trigger,
                channel: channel === 'all' ? null : channel,
                sourceAccountId: null,
              })
            }
          />
        )}
        {loading ? (
          <div className="grid gap-1.5">
            <Skeleton className="h-5 w-20" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : (
          <Options
            label={isChat ? '来源账号' : '收件邮箱'}
            items={options}
            value={selected ?? 'all'}
            onSelect={(id) => onChange({ ...trigger, sourceAccountId: id === 'all' ? null : id })}
          />
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {error
          ? '无法读取来源账号，请稍后重新打开。'
          : !loading && !sources.length
            ? '暂无可用账号，接入后才会触发。'
            : '仅匹配启用后收到的新消息。'}
      </p>
    </div>
  );
}

export function TriggerFields({
  trigger,
  timezone,
  onChange,
}: {
  trigger: RoutineTrigger;
  timezone: string;
  onChange: (trigger: RoutineTrigger) => void;
}) {
  const { prefs } = useDateTimeState();
  return (
    <div className="grid gap-4">
      <Choices<RoutineTrigger['kind']>
        catalog={triggers}
        selected={trigger.kind}
        onPick={(kind) => {
          if (kind !== trigger.kind) onChange(newTrigger(kind, timezone));
        }}
      />
      {trigger.kind === 'webhook' && (
        <p className="text-xs text-muted-foreground">
          发布后在任务列表配置 Webhook 地址与签名密钥。只能接收通过签名验证的请求。
        </p>
      )}
      {(trigger.kind === 'mail' || trigger.kind === 'chat') && (
        <IncomingFields trigger={trigger} onChange={onChange} />
      )}
      {trigger.kind === 'schedule' && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-3">
            <Options
              label="重复"
              value={String(trigger.weekday ?? 0)}
              items={Object.fromEntries(weekdays.entries())}
              onSelect={(day) => onChange({ ...trigger, weekday: Number(day) || null })}
            />
            <label className="grid gap-1.5">
              执行时区
              <WorkspaceInput
                placeholder="Asia/Shanghai"
                value={trigger.timezone ?? ''}
                onChange={(e) => onChange({ ...trigger, timezone: e.target.value })}
              />
            </label>
          </div>
          <div className="grid content-start gap-1.5">
            执行时间 · {trigger.time}
            <TimePicker
              value={trigger.time}
              hourCycle={prefs.timeFormat === '12h' ? 12 : 24}
              i18n={{
                labels: {
                  hour: '小时',
                  minute: '分钟',
                  am: '上午',
                  pm: '下午',
                  period: '上下午',
                  panelLabel: '执行时间',
                },
              }}
              onValueChange={(time: string | undefined) => {
                if (time) onChange({ ...trigger, time });
              }}
            >
              <TimePickerPanel className="w-full">
                <TimePickerColumns />
              </TimePickerPanel>
            </TimePicker>
          </div>
        </div>
      )}
    </div>
  );
}

function TaskFields({
  node,
  update,
}: {
  node: RoutineNode;
  update: (changes: Partial<RoutineNode>) => void;
}) {
  return (
    <>
      <label className="grid gap-1.5">
        待办标题
        <WorkspaceInput
          required
          maxLength={240}
          value={node.title ?? ''}
          placeholder="跟进 {{name}} 的询价"
          onChange={(e) => update({ title: e.target.value })}
        />
      </label>
      <label className="grid gap-1.5">
        说明
        <WorkspaceTextarea
          rows={3}
          maxLength={8000}
          value={node.description ?? ''}
          placeholder="补充客户需求或处理要求"
          onChange={(e) => update({ description: e.target.value || null })}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        {
          '用 {{date}} 引用日期，{{name}} 或 {{customer.name}} 引用输入字段。缺少引用值时会停止运行。'
        }
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Options
          label="优先级"
          items={TASK_PRIORITY_META}
          value={node.priority ?? 'normal'}
          onSelect={(priority) => update({ priority })}
        />
        <Options
          label="处理方式"
          items={TASK_ACTION_TYPE_META}
          value={node.actionType ?? 'internal'}
          onSelect={(actionType) => update({ actionType })}
        />
        <label className="grid gap-1.5">
          负责人
          <WorkspaceInput
            maxLength={200}
            placeholder="当前账号"
            value={node.assignee ?? ''}
            onChange={(e) => update({ assignee: e.target.value || null })}
          />
        </label>
        <label className="grid gap-1.5">
          客户名称（仅展示）
          <WorkspaceInput
            maxLength={240}
            placeholder="{{name}}"
            value={node.customerLabel ?? ''}
            onChange={(e) => update({ customerLabel: e.target.value || null })}
          />
        </label>
        <label className="grid gap-1.5 sm:col-span-2">
          关联 CRM 公司（可选）
          <WorkspaceInput
            placeholder="公司 ID、外部编号或 {{companyId}}"
            value={node.customerRef ?? ''}
            onChange={(e) => update({ customerRef: e.target.value || null })}
          />
          <span className="text-xs text-muted-foreground">
            留空不关联。填写后，如果当前账号找不到对应公司，这一步会停止。
          </span>
        </label>
        <label className="grid gap-1.5">
          创建后多少小时到期
          <WorkspaceInput
            type="number"
            min={1}
            max={8760}
            step={1}
            placeholder="不设截止时间"
            value={node.dueHours ?? ''}
            onChange={(e) =>
              update(
                e.target.value
                  ? { dueHours: Number(e.target.value) }
                  : { dueHours: null, remind: false },
              )
            }
          />
        </label>
        <label className="flex items-center gap-2">
          <Switch
            checked={Boolean(node.remind)}
            disabled={!node.dueHours}
            onCheckedChange={(remind: boolean) => update({ remind })}
          />
          到期提醒
        </label>
      </div>
    </>
  );
}

const scriptLimit = 8192;

function ScriptFields({
  node,
  update,
  bytes,
}: {
  node: RoutineNode;
  update: (changes: Partial<RoutineNode>) => void;
  bytes: number;
}) {
  const output = node.output || 'result';
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor="routine-script">JavaScript 函数体</label>
        <span
          className={
            bytes > scriptLimit ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'
          }
        >
          {bytes} / {scriptLimit} 字节
        </span>
      </div>
      <WorkspaceTextarea
        id="routine-script"
        value={node.code ?? ''}
        rows={8}
        className="font-mono"
        required
        aria-invalid={bytes > scriptLimit}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        placeholder={'return { summary: input.subject || input.text };'}
        onChange={(e) => update({ code: e.target.value })}
      />
      <p className="text-xs text-muted-foreground">
        从 input 读取数据，用 return 返回 JSON 值（最多 32
        KiB）。脚本同步执行，无法访问网络、文件和浏览器。
      </p>
      <label className="grid gap-1.5">
        保存为
        <WorkspaceInput
          required
          value={node.output ?? ''}
          placeholder="result"
          onChange={(e) => update({ output: e.target.value })}
        />
        <span className="text-xs wrap-anywhere text-muted-foreground">
          {'后续步骤可用 {{' +
            output +
            '}} 引用返回值。若返回包含 summary 的对象，使用 {{' +
            output +
            '.summary}}。'}
        </span>
      </label>
    </>
  );
}

const methods = { GET: 'GET', POST: 'POST', PUT: 'PUT', PATCH: 'PATCH', DELETE: 'DELETE' };

function outputHint({ kind, output, jsonOutput }: RoutineNode) {
  if (kind === 'ai_agent') {
    return (
      '后续可用 {{' +
      output +
      '.text}} 引用全文。' +
      (jsonOutput ? '若返回对象包含 reply，用 {{' + output + '.data.reply}} 引用回复。' : '')
    );
  }
  const base = '后续可引用 {{' + output + '.status}} 和 {{' + output;
  if (kind === 'send_mail') return base + '.jobId}}。进入发件队列不代表送达。';
  if (kind === 'reply_chat') return base + '.messageId}}。提交消息不代表送达。';
  return base + '.body}}。';
}

export function StepFields({
  node,
  trigger,
  previousOutputs,
  allowRemove,
  close,
  save,
  remove,
}: {
  node: RoutineNode;
  trigger: RoutineTrigger;
  previousOutputs: { all: string[]; text: string[] };
  allowRemove: boolean;
  close: () => void;
  save: (step: RoutineNode) => void;
  remove: () => void;
}) {
  const [step, setStep] = useState(node);
  const update = (changes: Partial<RoutineNode>) => setStep((prev) => ({ ...prev, ...changes }));
  const bytes = step.kind === 'script' ? new TextEncoder().encode(step.code ?? '').byteLength : 0;
  const invalidScript = step.kind === 'script' && (!step.code?.trim() || bytes > scriptLimit);
  const external = isExternalAction(step.kind);
  const paths = templatePaths(trigger, previousOutputs.text);
  const mail = useRoutineMailboxes(step.kind === 'send_mail');
  const senders = Object.fromEntries(
    (mail.data ?? [])
      .filter((account) => account.sendable)
      .map((account) => [account.id, account.email]),
  );
  const unavailable =
    step.kind === 'send_mail' &&
    (mail.isPending ||
      mail.isError ||
      (!!step.mailAccountId && !Object.hasOwn(senders, step.mailAccountId)));
  const issue = actionIssue(step, trigger);
  const disabled = invalidScript || !!issue || unavailable;
  return (
    <Modal
      width={step.kind === 'task' || step.kind === 'script' || external ? 'wide' : 'default'}
      title={actions[step.kind].title}
      close={close}
      footer={
        <DialogFooter>
          {allowRemove && (
            <Button variant="destructive" className="sm:mr-auto" onClick={remove}>
              <Trash2 />
              删除步骤
            </Button>
          )}
          <Button variant="outline" onClick={close}>
            取消
          </Button>
          <Button type="submit" form="routine-step" disabled={disabled}>
            完成
          </Button>
        </DialogFooter>
      }
    >
      <form
        id="routine-step"
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled) save(step);
        }}
      >
        {step.kind !== 'delay' && (
          <div className="grid gap-1 text-xs wrap-anywhere text-muted-foreground">
            <p>事件输入 · {sourceFields(trigger)}</p>
            {previousOutputs.all.length > 0 && (
              <p>此前步骤输出 · {previousOutputs.all.join('、')}</p>
            )}
          </div>
        )}
        {external ? (
          <>
            {step.kind === 'send_mail' && (
              <>
                {mail.isPending ? (
                  <div className="grid gap-1.5">
                    <Skeleton className="h-5 w-20" />
                    <Skeleton className="h-8 w-full" />
                  </div>
                ) : mail.isError ? (
                  <Button type="button" variant="outline" onClick={() => void mail.refetch()}>
                    无法读取发件邮箱，重新加载
                  </Button>
                ) : Object.keys(senders).length ? (
                  <Options
                    label="发件邮箱"
                    items={senders}
                    value={unavailable ? null : (step.mailAccountId ?? null)}
                    placeholder={
                      unavailable ? '原邮箱不可用，请重新选择' : '选择可发信的 Gmail 邮箱'
                    }
                    onSelect={(mailAccountId) => update({ mailAccountId })}
                  />
                ) : (
                  <p className="text-muted-foreground">请先接入有发信权限的 Gmail 邮箱。</p>
                )}
                <TemplateField
                  label="收件人"
                  paths={paths}
                  value={step.to}
                  onChange={(to) => update({ to })}
                  placeholder="一个邮箱地址或 {{senderEmail}}"
                  maxLength={320}
                />
                <TemplateField
                  label="邮件主题"
                  paths={paths}
                  value={step.subject}
                  onChange={(subject) => update({ subject })}
                  placeholder="关于您的询价"
                  maxLength={255}
                />
              </>
            )}
            {step.kind === 'reply_chat' && (
              <p className="text-xs text-muted-foreground">
                只回复触发本次运行的原会话，无法手动指定收件人。最多 2000 字，部分渠道限制更短。
              </p>
            )}
            {step.kind === 'ai_agent' ? (
              <>
                <p className="text-xs text-muted-foreground">
                  运行时会将指令和输入内容发给账号的默认 AI
                  模型。此步骤只生成内容，如需发送，请另加邮件或聊天步骤。
                </p>
                <label className="grid gap-1.5">
                  <span className="flex flex-wrap items-center justify-between gap-2">
                    给 AI 的指令
                    <span className="text-xs text-muted-foreground">
                      {new TextEncoder().encode(step.instruction ?? '').byteLength} / 4000 字节
                    </span>
                  </span>
                  <WorkspaceTextarea
                    required
                    rows={3}
                    value={step.instruction ?? ''}
                    onChange={(e) => update({ instruction: e.target.value })}
                    placeholder={
                      step.jsonOutput
                        ? '提取客户的需求，并起草一句回复。用 summary 表示需求，reply 表示回复。'
                        : '用两句话总结客户的需求，保留数量和交货日期。'
                    }
                  />
                </label>
                <TemplateField
                  label="输入内容"
                  paths={paths}
                  value={step.body}
                  onChange={(body) => update({ body })}
                  placeholder={
                    trigger.kind === 'mail'
                      ? '主题：{{subject}}，邮件摘要：{{text}}'
                      : '输入要处理的文字或插入字段，例如 {{text}}'
                  }
                  rows={4}
                  maxLength={32000}
                />
                <p className="text-xs text-muted-foreground">
                  请把会变化的内容放在这里。替换字段后最多 32000 字，且不超过 32 KiB。
                </p>
                <label className="flex items-center gap-2">
                  <Switch
                    checked={!!step.jsonOutput}
                    onCheckedChange={(jsonOutput: boolean) => update({ jsonOutput })}
                  />
                  输出 JSON 对象
                </label>
                {step.jsonOutput && (
                  <p className="text-xs text-muted-foreground">
                    请在指令里写明想要的字段，例如 reply。若模型没有返回有效的 JSON
                    对象，运行会停止。
                  </p>
                )}
              </>
            ) : step.kind === 'http' ? (
              <>
                <Options
                  label="请求方法"
                  items={methods}
                  value={step.method ?? 'GET'}
                  onSelect={(method) =>
                    update({ method, body: method === 'GET' ? null : step.body })
                  }
                />
                <TemplateField
                  label="请求地址"
                  paths={paths}
                  value={step.url}
                  onChange={(url) => update({ url })}
                  placeholder="https://api.example.com/orders/{{orderId}}"
                  maxLength={2048}
                />
                <p className="text-xs text-muted-foreground">
                  仅支持固定公网 HTTPS 域名。可在路径或查询参数中插入字段。请勿填写密钥。
                </p>
                {step.method !== 'GET' && (
                  <>
                    <TemplateField
                      label="请求正文（JSON，可选）"
                      paths={templatePaths(trigger, previousOutputs.all)}
                      value={step.body}
                      onChange={(body) => update({ body })}
                      placeholder={'{"summary": "{{result.summary}}"}'}
                      maxLength={32768}
                      rows={5}
                      json
                    />
                    <p className="text-xs text-muted-foreground">
                      {'最多 32 KiB。单独的 "{{字段}}" 保留原始类型，与文字拼接时转为字符串。'}
                    </p>
                  </>
                )}
              </>
            ) : (
              <TemplateField
                label={step.kind === 'send_mail' ? '邮件正文' : '回复内容'}
                paths={paths}
                value={step.body}
                onChange={(body) => update({ body })}
                placeholder="输入纯文本，可插入上一步输出"
                rows={5}
                maxLength={step.kind === 'send_mail' ? 16000 : 2000}
              />
            )}
            <label className="grid gap-1.5">
              保存为
              <WorkspaceInput
                required
                value={step.output ?? ''}
                placeholder="输出字段名"
                onChange={(e) => update({ output: e.target.value })}
              />
              {step.output && (
                <span className="text-xs wrap-anywhere text-muted-foreground">
                  {outputHint(step)}
                </span>
              )}
            </label>
            {issue && !unavailable && (
              <p role="status" className="text-xs text-muted-foreground">
                {issue}
              </p>
            )}
          </>
        ) : step.kind === 'script' ? (
          <ScriptFields node={step} update={update} bytes={bytes} />
        ) : step.kind === 'task' ? (
          <TaskFields node={step} update={update} />
        ) : step.kind === 'delay' ? (
          <label className="grid gap-1.5">
            等待分钟数
            <WorkspaceInput
              type="number"
              required
              step={1}
              min={1}
              max={525600}
              value={step.minutes ?? ''}
              onChange={(e) => update({ minutes: e.target.value ? Number(e.target.value) : null })}
            />
          </label>
        ) : (
          <>
            <label className="grid gap-1.5">
              输入字段
              <WorkspaceInput
                required
                placeholder="例如 payload.html"
                value={step.field ?? ''}
                onChange={(e) => update({ field: e.target.value })}
              />
            </label>
            {step.kind === 'condition' ? (
              <>
                <Options
                  label="判断方式"
                  value={step.operator ?? 'present'}
                  items={operators}
                  onSelect={(operator) =>
                    update({ operator, value: operator === 'present' ? null : step.value })
                  }
                />
                {step.operator !== 'present' && (
                  <label className="grid gap-1.5">
                    比较值
                    <WorkspaceInput
                      required
                      maxLength={1024}
                      value={step.value ?? ''}
                      onChange={(e) => update({ value: e.target.value })}
                    />
                  </label>
                )}
                <p className="text-xs text-muted-foreground">
                  满足条件走「是」，否则走「否」。未连接的分支会结束运行。
                </p>
                {step.next && step.otherwise && (
                  <Button
                    variant="outline"
                    onClick={() => update({ next: step.otherwise, otherwise: step.next })}
                  >
                    交换「是」和「否」的后续步骤
                  </Button>
                )}
              </>
            ) : (
              <label className="grid gap-1.5">
                保存为
                <WorkspaceInput
                  required
                  placeholder="例如 text"
                  value={step.output ?? ''}
                  onChange={(e) => update({ output: e.target.value })}
                />
                <span className="text-xs text-muted-foreground">
                  {'后续步骤可通过 {{' + (step.output || 'text') + '}} 引用结果。'}
                </span>
              </label>
            )}
          </>
        )}
      </form>
    </Modal>
  );
}
