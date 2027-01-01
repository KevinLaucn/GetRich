import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { WorkspaceInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import type { WhatsAppTemplate } from '@/services/http-client';
import { createTemplate, listTemplates, sendTemplate, reconcileTemplate } from '@/services/integrations/whatsapp';
import type { useWhatsAppAction } from './useWhatsAppAction';

type Action = ReturnType<typeof useWhatsAppAction>;
const statuses = new Map([
  ['PENDING', '审核中'], ['APPROVED', '已批准'], ['REJECTED', '已拒绝'],
  ['PAUSED', '已暂停'], ['DISABLED', '已停用'], ['IN_APPEAL', '申诉中'],
]);
const categories = new Map([['UTILITY', '实用'], ['MARKETING', '营销'], ['AUTHENTICATION', '身份验证']]);
const definiteRefusals = new Set([
  'whatsapp_recipient_not_allowed', 'whatsapp_template_parameters', 'whatsapp_template_changed',
  'whatsapp_permission_denied', 'whatsapp_rate_limited', 'whatsapp_invalid_target', 'whatsapp_refused',
]);

function Field({ id, label, value, change, disabled, placeholder }: {
  id: string; label: string; value: string; change: (value: string) => void; disabled: boolean; placeholder?: string;
}) {
  return <div className="integration-form-row">
    <label htmlFor={id}>{label}</label>
    <WorkspaceInput appearance="surface" className="h-8 px-2.5" id={id} disabled={disabled} placeholder={placeholder}
      value={value} autoComplete="off" onChange={event => change(event.currentTarget.value)} />
  </div>;
}

function Variables({ examples, count, values, update, busy }: {
  examples?: boolean; count: number; values: string[]; update: (values: string[]) => void; busy: boolean;
}) {
  return Array.from({ length: count }, (_, index) => <Field key={index}
    id={(examples ? 'waTemplateExample' : 'waTemplateValue') + (index + 1)}
    label={(examples ? '示例 ' : '参数 ') + (index + 1)} disabled={busy} value={values[index] ?? ''}
    change={value => { const next = values.slice(); next[index] = value; update(next); }} />);
}

function complete(values: string[], count: number) {
  return Array.from({ length: count }, (_, index) => values[index]).every(v =>
    v?.trim() && !/[{}\p{Cc}]/u.test(v) && new TextEncoder().encode(v).length <= 256);
}

function preview(body: string, values: string[]) {
  return body.replace(/\{\{(\d+)\}\}/g, (original, position) => values[Number(position) - 1] || original);
}

function NewTemplate({ action, revision, done }: { action: Action; revision: string; done: (message: string) => void }) {
  const [name, setName] = useState('');
  const [language, setLanguage] = useState('en_US');
  const [category, setCategory] = useState('UTILITY');
  const [body, setBody] = useState('');
  const [examples, setExamples] = useState<string[]>([]);
  const slots = Array.from(body.matchAll(/\{\{(\d+)\}\}/g));
  const count = slots.length;
  // Match Rust's Unicode scalar count rather than the textarea's UTF-16 limit.
  const bodyTooLong = Array.from(body).length > 1024;
  const valid = /^[a-z0-9_]{1,128}$/.test(name) && /^[a-zA-Z_]{2,12}$/.test(language)
    && !!body.trim() && !bodyTooLong && count <= 10 && slots.every((slot, index) => slot[1] === String(index + 1))
    && !/[{}]/.test(body.replace(/\{\{\d+\}\}/g, '')) && complete(examples, count);
  return <>
    <Field id="waTemplateName" label="模板名称" value={name} change={setName} disabled={action.busy} placeholder="小写字母、数字和下划线" />
    <Field id="waTemplateLanguage" label="语言代码" value={language} change={setLanguage} disabled={action.busy} />
    <div className="integration-form-row">
      <span>模板类别</span>
      <div className="flex gap-2">{['UTILITY', 'MARKETING'].map(value => <Button key={value} size="sm"
        variant={category === value ? 'default' : 'outline'} aria-pressed={category === value}
        disabled={action.busy} onClick={() => setCategory(value)}>{categories.get(value)}</Button>)}</div>
    </div>
    <div className="integration-form-row">
      <label htmlFor="waTemplateBody">正文</label>
      <div className="min-w-0">
        <WorkspaceTextarea id="waTemplateBody" rows={4} value={body} disabled={action.busy}
          aria-invalid={bodyTooLong || undefined} aria-describedby={bodyTooLong ? "waTemplateBodyLength" : undefined}
          placeholder="按顺序插入 {{1}}、{{2}} 等参数，最多 10 个" onChange={event => setBody(event.currentTarget.value)} />
        {bodyTooLong && <small id="waTemplateBodyLength" className="text-muted-foreground">正文最多 1024 字。</small>}
      </div>
    </div>
    <Variables examples busy={action.busy} count={Math.min(10, count)} values={examples} update={setExamples} />
    {body.trim() && <div className="integration-form-row">
      <span>消息预览</span>
      <p className="min-w-0 wrap-anywhere whitespace-pre-wrap text-sm">{preview(body, examples)}</p>
    </div>}
    <small className="text-muted-foreground">示例将随模板提交给 Meta 审核，请使用虚构数据。</small>
    <Button size="sm" className="justify-self-end" disabled={action.busy || !valid}
      onClick={() => void action.run(signal => createTemplate({
        expectedRevision: revision, name, language, category, body, examples: examples.slice(0, count),
      }, signal), result => done('模板已提交 · ' + (statuses.get(result.status) ?? result.status)),
      '未能确认提交结果，请先刷新列表核对。')}>提交审核</Button>
  </>;
}

function TestTemplate({ action, revision, recipient, attempts, template, after, done }: {
  attempts: Map<string, string>;
  action: Action; revision: string; recipient: string; template: WhatsAppTemplate; after: string | null; done: (message: string) => void;
}) {
  const [values, setValues] = useState<string[]>([]);
  const [refusedId, setRefusedId] = useState<string | null>(null);
  const [unresolved, setUnresolved] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const count = template.parameters ?? 0;
  // Match the server's template_identity. The configuration revision binds the recipient.
  const key = JSON.stringify([template.name, template.language, values]);
  const message = {
    expectedRevision: revision, id: template.id, language: template.language, name: template.name,
    body: template.body, values, confirmed: true, after,
  };
  function check(resolution: string | null) {
    const requestId = unresolved ?? attempts.get(key) ?? refusedId ?? crypto.randomUUID();
    setNotice('');
    void action.run(signal => reconcileTemplate({
      message: { ...message, requestId, confirmed: !!resolution }, resolution,
    }, signal), result => {
      setUnresolved(result.unresolvedRequestId ?? null);
      if (result.unresolvedRequestId) {
        attempts.set(key, result.unresolvedRequestId);
        return;
      }
      if (resolution || ['accepted', 'resolved', 'refused'].includes(result.requestStatus ?? '')) attempts.delete(key);
      if (result.requestStatus === 'accepted') done('平台已接受，请在会话中核对送达状态。本次未重发。');
      else if (resolution) done('已记录核对结果，本次未重发。');
      else if (result.requestStatus === 'resolved') done('上次提交已经人工核对，送达状态请以接收端为准。');
      else if (result.requestStatus === 'refused') {
        setRefusedId(requestId);
        setNotice('上次提交已被拒绝，请核对后再试。');
      } else setNotice('当前内容没有待核对记录，不能确认是否发出。请核对会话和接收端。');
    }, '暂时无法核对，请在发送一分钟后再试。');
  }
  function send() {
    const previous = attempts.get(key);
    const requestId = previous ?? crypto.randomUUID();
    void action.run(signal => {
      attempts.set(key, requestId);
      setRefusedId(null);
      setNotice('');
      return sendTemplate({ ...message, requestId }, signal);
    }, result => {
      const uncertain = ['sending', 'unknown'].includes(result.deliveryStatus);
      if (!uncertain) attempts.delete(key);
      done(result.deliveryStatus === 'failed' ? '发送失败'
        : result.deliveryStatus === 'pending' ? '平台正在审核本条消息，尚未确认发出。'
        : uncertain ? '发送结果待确认，请核对会话。'
        : '平台已接受，请在会话中核对送达状态。');
    }, '发送结果未确认，请先核对会话，避免重复发送。', code => {
      // A new preflight failure cannot disprove an earlier accepted send.
      if (!previous && definiteRefusals.has(code)) {
        attempts.delete(key);
        setRefusedId(requestId);
      }
    });
  }
  return <>
    <span className="text-sm wrap-anywhere">{template.name} · {template.language}</span>
    <Variables busy={action.busy || !!unresolved} values={values} count={count}
      update={next => { setNotice(''); setRefusedId(null); setValues(next); }} />
    <p className="wrap-anywhere whitespace-pre-wrap text-sm">
      {preview(template.body, values)}
    </p>
    {unresolved ? <>
      <small className="text-muted-foreground">上次向 +{recipient} 提交的结果不明。请先在接收端核实，一分钟后再记录结果。此操作不会发送消息。</small>
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="outline" disabled={action.busy} onClick={() => check(null)}>核对上次发送</Button>
        <Button size="sm" variant="outline" disabled={action.busy} onClick={() => check('user_confirmed_not_sent')}>已确认未发出</Button>
        <Button size="sm" variant="outline" disabled={action.busy} onClick={() => check('user_confirmed_sent')}>已确认发出</Button>
      </div>
    </> : <>
    <small className="text-muted-foreground">{template.status === 'APPROVED'
      ? '将通过 WhatsApp 实际发送至 +' + recipient + '。请确认该号码已同意接收。'
      : '仅核对 +' + recipient + ' 的历史提交，请填写上次发送使用的参数。'}</small>
    {notice && <span role="status" className="text-sm">{notice}</span>}
    <div className="flex flex-wrap justify-end gap-2">
    <Button size="sm" variant="outline" disabled={action.busy || !complete(values, count)}
      onClick={() => check(null)}>核对上次发送</Button>
    {template.status === 'APPROVED' && <Button size="sm" className="justify-self-end" disabled={action.busy || !complete(values, count)}
      onClick={send}>确认发送</Button>}
    </div>
    </>}
  </>;
}

export function WhatsAppTemplates({ scope, revision, recipient, attempts, action }: {
  scope: string; revision: string; recipient: string; attempts: Map<string, string>; action: Action;
}) {
  const [after, setAfter] = useState<string | null>(null);
  const [form, setForm] = useState<WhatsAppTemplate | 'create' | null>(null);
  const [notice, setNotice] = useState('');
  const query = useQuery({
    queryKey: ['whatsapp-templates', scope, revision, after],
    queryFn: async ({ signal }) => {
      try { return await listTemplates({ expectedRevision: revision, after }, signal); }
      catch (reason) {
        if (!signal.aborted && reason && typeof reason === 'object' && 'code' in reason &&
          ['integration_changed', 'integration_disabled', 'whatsapp_token_invalid'].includes(String(reason.code))) await action.refresh();
        throw reason;
      }
    },
    retry: false, refetchOnWindowFocus: false, gcTime: 0, meta: { persist: false },
  });
  function refresh() {
    if (after) setAfter(null);
    else void query.refetch();
  }
  function done(message: string) {
    action.clearError();
    setNotice(message);
    if (message && form === 'create') refresh();
    setForm(null);
  }
  return <Frame spacing="sm" className="min-w-0">
    <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
      <FrameTitle>{!form ? '消息模板' : form === 'create' ? '新建模板' : form.status === 'APPROVED' ? '测试发送' : '核对记录'}</FrameTitle>
      {form ? <Button size="sm" variant="outline" disabled={action.busy} onClick={() => done('')}>返回列表</Button>
        : <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={query.isFetching} onClick={refresh}>刷新列表</Button>
          <Button size="sm" onClick={() => setForm('create')}>新建模板</Button>
        </div>}
    </FrameHeader>
    {form ? <FramePanel className="grid min-w-0 gap-3">
      {form === 'create' ? <NewTemplate action={action} revision={revision} done={done} />
        : <TestTemplate action={action} revision={revision} recipient={recipient} attempts={attempts} template={form} after={after} done={done} />}
    </FramePanel> : <>
      {notice && <FramePanel role="status" className="text-sm">{notice}</FramePanel>}
      {!recipient && <FramePanel className="text-xs text-muted-foreground">设置测试接收号码后可发送已批准的文本模板。</FramePanel>}
      {query.isError ? <FramePanel role="alert">读取失败，请核对权限后刷新。</FramePanel>
        : query.isPending ? <FramePanel><Skeleton className="h-8 w-full" /></FramePanel>
        : !query.data.items.length ? <FramePanel>暂无模板</FramePanel> : query.data.items.map(item =>
          <FramePanel key={item.id} className="grid min-w-0 gap-2 text-sm wrap-anywhere">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{item.name} · {item.language}</span>
              {['PAUSED', 'DISABLED'].includes(item.status) && item.parameters != null
                ? <Button size="sm" variant="outline" disabled={!recipient || query.isFetching} onClick={() => setForm(item)}>核对记录</Button>
                : <Button size="sm" variant="outline" disabled={!recipient || item.status !== 'APPROVED' || item.parameters == null || query.isFetching}
                    onClick={() => setForm(item)}>测试发送</Button>}
            </div>
            <small className="text-muted-foreground">{categories.get(item.category) ?? item.category} · {statuses.get(item.status) ?? item.status}
              {item.reason && ' · ' + item.reason}{item.parameters == null && ' · 此格式仅支持查看'}</small>
            <p className="whitespace-pre-wrap">{item.body}</p>
          </FramePanel>)}
      {query.data?.after && <FramePanel><Button size="sm" variant="outline" disabled={query.isFetching}
        onClick={() => setAfter(query.data?.after ?? null)}>下一页</Button></FramePanel>}
    </>}
  </Frame>;
}
