import { useState } from 'react';
import { ArrowLeft, ArrowRight, Check, List, Play, Plus, Redo2, Save, Undo2 } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { notify } from '@/components/common/notifications';
import { WorkspaceInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import type {
  RoutineDefinition,
  RoutineNode,
  RoutinePreview,
  RoutineRecord,
  RoutineTrigger,
} from '@/generated/api/types.gen';
import { getDateTimePreferences, resolveEffectiveTimeZone } from '@/lib/datetime';
import { getMemoryCacheScope } from '@/lib/query-client';
import {
  actions,
  caption,
  externalActionNames,
  isExternalAction,
  sourceFields,
  triggers,
} from './catalog';
import { ActionConfirmation } from './ActionConfirmation';
import {
  actionIssue,
  entry,
  insert,
  limit,
  newStep,
  newTrigger,
  nextAt,
  previousOutputs,
  remove,
  type Outlet,
} from './graph';
import { RoutineCanvas } from './RoutineCanvas';
import { Choices, IncomingFields, StepFields, TriggerFields } from './StepFields';

interface StudioProps {
  rule?: RoutineRecord;
  onEnter?: () => void;
  onClose: () => void;
  onSave: (name: string, definition: RoutineDefinition, publish: boolean) => Promise<void>;
  onPreview: (definition: RoutineDefinition, sample: string) => Promise<RoutinePreview>;
}

function Start({
  timezone,
  close,
  start,
}: {
  timezone: string;
  close: () => void;
  start: (name: string, definition: RoutineDefinition) => void;
}) {
  const [trigger, setTrigger] = useState<RoutineTrigger>();
  const event = trigger?.kind;
  const [kind, setKind] = useState<RoutineNode['kind']>();
  const [name, setName] = useState<string>();
  const title = event && kind ? triggers[event].title + ' · ' + actions[kind].title : '';
  function enter() {
    if (!trigger || !kind) return;
    const first = newStep(kind);
    start(name?.trim() || title, {
      schemaVersion: 1,
      trigger,
      first: first.id,
      nodes: [first],
    });
  }
  return (
    <Modal
      title="新建例行任务"
      close={close}
      width="wide"
      footer={
        <DialogFooter>
          {event ? (
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setTrigger(undefined);
                  setKind(undefined);
                }}
              >
                <ArrowLeft />
                重选事件
              </Button>
              <WorkspaceInput
                aria-label="例行任务名称"
                placeholder="例行任务名称"
                maxLength={120}
                value={name ?? title}
                onChange={(e) => setName(e.target.value)}
              />
              <Button disabled={!kind} onClick={enter}>
                进入画布
                <ArrowRight />
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={close}>
              取消
            </Button>
          )}
        </DialogFooter>
      }
    >
      <div className="grid gap-4">
        <div className="flex items-center gap-3">
          <span className={event ? 'text-muted-foreground' : 'font-medium'}>
            {event ? triggers[event].title : '1　选择触发事件'}
          </span>
          <ArrowRight className="size-4 text-muted-foreground" />
          <span className={event ? 'font-medium' : 'text-muted-foreground'}>
            {kind ? actions[kind].title : '2　选择下一步'}
          </span>
        </div>
        {trigger && (event === 'chat' || event === 'mail') && (
          <IncomingFields trigger={trigger} onChange={setTrigger} />
        )}
        {event ? (
          <Choices<RoutineNode['kind']>
            allowReply={event === 'chat'}
            catalog={actions}
            selected={kind}
            onPick={setKind}
          />
        ) : (
          <Choices<RoutineTrigger['kind']>
            catalog={triggers}
            onPick={(kind) => setTrigger(newTrigger(kind, timezone))}
          />
        )}
      </div>
    </Modal>
  );
}

type DialogState =
  | { kind: 'insert'; outlet: Outlet }
  | { kind: 'edit'; step: RoutineNode; insertAt?: Outlet }
  | { kind: 'trigger'; value: RoutineTrigger }
  | { kind: 'discard' | 'preview' | 'outline' | 'publish' };

function previewTemplate({ trigger, nodes }: RoutineDefinition) {
  const common = { name: '…', text: '…', sourceAccountId: '…' };
  const sample =
    trigger.kind === 'mail'
      ? { ...common, subject: '…', senderEmail: 'sender@example.com' }
      : trigger.kind === 'chat'
        ? { ...common, channel: trigger.channel ?? '…', conversationId: '…' }
        : trigger.kind === 'schedule'
          ? {}
          : { name: '…', text: '…', html: '<p>…</p>' };
  const outputs = new Map<string, unknown>();
  for (const node of nodes) {
    if (!node.output) continue;
    if (node.kind === 'http') outputs.set(node.output, { status: 200, body: {} });
    if (node.kind === 'ai_agent') {
      const text = '模拟回复内容';
      const data = { reply: text };
      outputs.set(node.output, node.jsonOutput ? { text: JSON.stringify(data), data } : { text });
    }
  }
  return JSON.stringify({ ...sample, ...Object.fromEntries(outputs) }, null, 2);
}

export function RoutineStudio({ rule, onEnter, onClose, onSave, onPreview }: StudioProps) {
  const [scope] = useState(getMemoryCacheScope);
  const timezone = resolveEffectiveTimeZone(getDateTimePreferences().timeZone);
  const [name, setName] = useState(rule?.name ?? '');
  const [initial] = useState(rule);
  const [history, setHistory] = useState<RoutineDefinition[]>(() =>
    rule ? [rule.definition] : [],
  );
  const [index, setIndex] = useState(0);
  const [dialog, setDialog] = useState<DialogState>();
  const [busy, setBusy] = useState<'preview' | 'draft' | 'publish'>();
  const [sample, setSample] = useState('{}');
  const [preview, setPreview] = useState<RoutinePreview>();
  const def = history[index];

  function close() {
    setDialog(undefined);
  }
  function change(next: RoutineDefinition) {
    setPreview(undefined);
    const stack = [...history.slice(0, index + 1), next].slice(-50);
    setHistory(stack);
    setIndex(stack.length - 1);
    close();
  }
  function move(delta: number) {
    setPreview(undefined);
    setIndex(index + delta);
  }
  function add(outlet: Outlet) {
    setDialog({ kind: 'insert', outlet });
  }
  function configure(step?: RoutineNode) {
    setDialog(step ? { kind: 'edit', step } : { kind: 'trigger', value: def.trigger });
  }

  async function submit(mode: NonNullable<typeof busy>) {
    if (busy || scope !== getMemoryCacheScope()) return;
    setBusy(mode);
    try {
      if (mode === 'preview') {
        const result = await onPreview(def, sample);
        if (scope === getMemoryCacheScope()) setPreview(result);
      } else {
        await onSave(name.trim(), def, mode === 'publish');
      }
    } catch (error) {
      if (scope !== getMemoryCacheScope()) return;
      notify.error({
        title:
          error instanceof Error
            ? error.message
            : mode === 'preview'
              ? '试运行失败，请检查输入数据'
              : '保存失败，请稍后重试',
      });
    } finally {
      setBusy(undefined);
    }
  }

  if (!def)
    return (
      <Start
        timezone={timezone}
        close={onClose}
        start={(title, definition) => {
          onEnter?.();
          setName(title);
          setHistory([definition]);
          if (definition.trigger.kind === 'schedule')
            setDialog({ kind: 'trigger', value: definition.trigger });
          else if (
            definition.nodes[0].kind === 'script' ||
            isExternalAction(definition.nodes[0].kind)
          )
            configure(definition.nodes[0]);
        }}
      />
    );

  const dirty = !initial || name !== initial.name || def !== initial.definition;
  const effects = externalActionNames(def.nodes.map((node) => node.kind));
  const incompleteAction = def.nodes.find((node) => actionIssue(node, def.trigger));
  const invalidTrigger =
    dialog?.kind === 'trigger' &&
    dialog.value.kind !== 'chat' &&
    def.nodes.some((node) => node.kind === 'reply_chat');
  const hasHttp = def.nodes.some((node) => node.kind === 'http');
  const hasAi = def.nodes.some((node) => node.kind === 'ai_agent');
  const incompleteScript = def.nodes.some(
    (node) => node.kind === 'script' && (!node.code?.trim() || !node.output?.trim()),
  );
  const pendingStep = def.nodes.some(
    (node) => (node.kind === 'condition' || node.kind === 'delay') && !node.next && !node.otherwise,
  );
  const ordered = [undefined, ...def.nodes];
  const insertSource =
    dialog?.kind === 'insert' ? def.nodes.find((node) => node.id === dialog.outlet.id) : undefined;
  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto"
      aria-label="编辑例行任务"
    >
      <div className="flex flex-wrap items-center gap-2" inert={!!busy}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="返回例行任务"
          onClick={() => (dirty ? setDialog({ kind: 'discard' }) : onClose())}
        >
          <ArrowLeft />
        </Button>
        <WorkspaceInput
          className="min-w-36 flex-1"
          aria-label="例行任务名称"
          placeholder="例行任务名称"
          maxLength={120}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="撤销"
            disabled={!index}
            onClick={() => move(-1)}
          >
            <Undo2 />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="重做"
            disabled={index === history.length - 1}
            onClick={() => move(1)}
          >
            <Redo2 />
          </Button>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setDialog({ kind: 'preview' })}>
            <Play />
            试运行
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!name.trim()}
            onClick={() => void submit('draft')}
          >
            {busy === 'draft' ? <Spinner /> : <Save />}保存草稿
          </Button>
          <Button
            size="sm"
            disabled={!name.trim() || pendingStep || incompleteScript || !!incompleteAction}
            onClick={() => (effects ? setDialog({ kind: 'publish' }) : void submit('publish'))}
          >
            {busy === 'publish' && <Spinner />}发布
          </Button>
        </div>
      </div>
      <div className="min-h-64 min-w-0 flex-1" inert={!!busy}>
        <RoutineCanvas
          key={def.nodes.length}
          definition={def}
          change={change}
          preview={preview}
          add={add}
          configure={configure}
        />
      </div>
      <div
        className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
        inert={!!busy}
      >
        <Button variant="ghost" size="sm" onClick={() => setDialog({ kind: 'outline' })}>
          <List />
          步骤 {def.nodes.length}
        </Button>
        <span role="status" className="min-w-0 flex-1">
          {incompleteAction
            ? '请先配置「' + actions[incompleteAction.kind].title + '」'
            : incompleteScript
              ? '点击 JS 脚本节点填写代码和输出字段'
              : pendingStep
                ? '请为条件或等待步骤添加下一步'
                : initial?.hasKey && def.trigger.kind !== 'webhook'
                  ? '发布后原 Webhook 签名密钥将失效'
                  : initial?.publishedRevision && !initial.enabled
                    ? '当前已暂停，发布后将重新启用'
                    : dirty
                      ? '有未保存的修改'
                      : '点击节点设置参数，拖动节点调整位置'}
        </span>
        {preview && (
          <Badge variant="success-light" className="ml-auto">
            已试运行
          </Badge>
        )}
      </div>

      {dialog?.kind === 'publish' && (
        <ActionConfirmation
          name={name}
          effects={effects}
          action="发布"
          busy={!!busy}
          close={close}
          confirm={() => void submit('publish')}
        />
      )}
      {dialog?.kind === 'trigger' && (
        <Modal
          title="触发事件"
          close={close}
          width="wide"
          footer={
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                取消
              </Button>
              <Button
                disabled={invalidTrigger}
                onClick={() => change({ ...def, trigger: dialog.value })}
              >
                完成
              </Button>
            </DialogFooter>
          }
        >
          <TriggerFields
            trigger={dialog.value}
            timezone={timezone}
            onChange={(value) => setDialog({ ...dialog, value })}
          />
          {invalidTrigger && (
            <p className="mt-3 text-xs text-destructive">
              「回复聊天消息」只能由收到聊天消息触发。更换事件前请先删除回复步骤。
            </p>
          )}
        </Modal>
      )}
      {dialog?.kind === 'insert' && (
        <Modal
          title={nextAt(def, dialog.outlet) ? '插入步骤' : '选择下一步'}
          close={close}
          width="wide"
        >
          <div className="grid gap-4">
            <div className="flex items-center gap-2">
              {insertSource ? actions[insertSource.kind].title : triggers[def.trigger.kind].title}
              {insertSource?.kind === 'condition' &&
                (dialog.outlet.port === 'next' ? ' · 是' : ' · 否')}
              <ArrowRight className="size-4" />
              下一步
            </div>
            <Choices<RoutineNode['kind']>
              catalog={actions}
              allowReply={def.trigger.kind === 'chat'}
              onPick={(kind) => {
                const node = newStep(kind);
                if (node.kind === 'script' || isExternalAction(node.kind)) {
                  setDialog({ kind: 'edit', step: node, insertAt: dialog.outlet });
                } else {
                  change(insert(def, dialog.outlet, node));
                }
              }}
            />
          </div>
        </Modal>
      )}
      {dialog?.kind === 'edit' && (
        <StepFields
          node={dialog.step}
          trigger={def.trigger}
          previousOutputs={previousOutputs(
            dialog.insertAt ? insert(def, dialog.insertAt, dialog.step) : def,
            dialog.step.id,
            preview,
            sample,
          )}
          close={close}
          allowRemove={
            !dialog.insertAt && def.nodes.length > 1 && !(dialog.step.next && dialog.step.otherwise)
          }
          remove={() => change(remove(def, dialog.step))}
          save={(step) =>
            change(
              dialog.insertAt
                ? insert(def, dialog.insertAt, step)
                : { ...def, nodes: def.nodes.map((node) => (node.id === step.id ? step : node)) },
            )
          }
        />
      )}
      {dialog?.kind === 'outline' && (
        <Modal title="全部步骤" close={close} width="wide">
          <div className="grid gap-2">
            {ordered.map((node, i) => {
              const {
                icon: Icon,
                title,
                tone,
              } = node ? actions[node.kind] : triggers[def.trigger.kind];
              return (
                <div key={node?.id ?? entry.id} className="flex flex-wrap items-center gap-1">
                  <Button
                    variant="ghost"
                    className="h-auto min-w-0 flex-1 justify-start py-2 text-left"
                    onClick={() => configure(node)}
                  >
                    <Icon className={tone} />
                    <span className="grid min-w-0 gap-1">
                      <span>
                        {i || '事件'} · {title}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {caption(def.trigger, node)}
                      </span>
                    </span>
                  </Button>
                  {(node?.kind === 'condition'
                    ? (['next', 'otherwise'] as const)
                    : (['next'] as const)
                  ).map((port) => {
                    const outlet: Outlet = { id: node?.id ?? entry.id, port };
                    const to = ordered.findIndex((step) => step?.id === nextAt(def, outlet));
                    return (
                      <Button
                        key={port}
                        variant="outline"
                        size="xs"
                        disabled={def.nodes.length >= limit}
                        onClick={() => add(outlet)}
                      >
                        {node?.kind === 'condition' && (port === 'next' ? '是' : '否')}
                        {to > 0 && ' → ' + to}
                        <Plus />
                      </Button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </Modal>
      )}
      {dialog?.kind === 'preview' && (
        <Modal
          title="试运行"
          width="wide"
          close={close}
          dismissDisabled={!!busy}
          footer={
            <DialogFooter>
              <Button variant="outline" disabled={!!busy} onClick={close}>
                返回画布
              </Button>
              <Button disabled={!!busy} onClick={() => void submit('preview')}>
                {busy ? <Spinner /> : <Play />}开始试运行
              </Button>
            </DialogFooter>
          }
        >
          <div className="grid gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="routine-preview-input">输入数据（JSON 对象）</label>
              {(def.trigger.kind !== 'schedule' || hasHttp || hasAi) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!!busy || (!!sample.trim() && sample.trim() !== '{}')}
                  onClick={() => {
                    setSample(previewTemplate(def));
                    setPreview(undefined);
                  }}
                >
                  填入字段模板
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{sourceFields(def.trigger)}</p>
            <WorkspaceTextarea
              id="routine-preview-input"
              rows={def.trigger.kind === 'chat' || def.trigger.kind === 'mail' ? 7 : 5}
              spellCheck={false}
              disabled={!!busy}
              value={sample}
              placeholder={'{"name":"…","html":"<p>…</p>"}'}
              onChange={(e) => {
                setSample(e.target.value);
                setPreview(undefined);
              }}
            />
            <p className="text-xs text-muted-foreground">
              试运行不会调用 AI 模型、创建待办、发送邮件、回复聊天或请求外部接口。
              {hasAi && ' 可用「填入字段模板」设置 AI 模拟结果，后续步骤会使用这些内容。'}
              {hasHttp &&
                ' 可在输入中用 HTTP 输出字段名提供模拟响应，默认值为 {"status":200,"body":{}}。'}
            </p>
            {preview && (
              <Frame spacing="sm">
                <FrameHeader>
                  <FrameTitle>
                    试运行结果 · 已执行 {preview.steps.length} 步
                    {def.nodes.some((node) => node.kind === 'task') &&
                      ' · 预计生成 ' +
                        preview.steps.filter((step) => step.taskTitle).length +
                        ' 条待办'}
                  </FrameTitle>
                </FrameHeader>
                {preview.steps.map((step) => {
                  const node = def.nodes.find((n) => n.id === step.nodeId);
                  return (
                    <FramePanel key={step.nodeId}>
                      <div className="flex items-center gap-2">
                        <Check className="size-4 text-success" />
                        {node && actions[node.kind].title}
                      </div>
                      <p className="mt-1 text-sm wrap-anywhere text-muted-foreground">
                        {step.taskTitle || step.summary}
                      </p>
                      {node &&
                        (node.kind === 'script' || isExternalAction(node.kind)) &&
                        step.outputJson != null && (
                          <label className="mt-2 grid gap-1 text-xs">
                            {node.kind === 'script'
                              ? '输出 · ' + node.output
                              : node.kind === 'ai_agent'
                                ? '模型输入预览（未调用 AI）'
                                : '请求预览（未发送）'}
                            <WorkspaceTextarea
                              readOnly
                              spellCheck={false}
                              rows={3}
                              className="font-mono"
                              value={step.outputJson}
                            />
                          </label>
                        )}
                    </FramePanel>
                  );
                })}
              </Frame>
            )}
          </div>
        </Modal>
      )}
      {dialog?.kind === 'discard' && (
        <Modal
          title="放弃未保存的修改？"
          close={close}
          footer={
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                继续编辑
              </Button>
              <Button variant="destructive" onClick={onClose}>
                放弃修改
              </Button>
            </DialogFooter>
          }
        >
          返回列表后，本次未保存的内容将会丢失。
        </Modal>
      )}
    </section>
  );
}
