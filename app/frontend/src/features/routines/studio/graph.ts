import type {
  RoutineDefinition,
  RoutineNode,
  RoutinePreview,
  RoutineTrigger,
} from '@/generated/api/types.gen';
import { createUuid } from '@/lib/id';

export type Outlet = { id: string; port: 'next' | 'otherwise' };
export const entry: Outlet = { id: 'trigger', port: 'next' };
export const limit = 64;

export function newTrigger(kind: RoutineTrigger['kind'], timezone: string): RoutineTrigger {
  return kind === 'schedule' ? { kind, timezone, time: '09:00' } : { kind };
}

export function newStep(kind: RoutineNode['kind']): RoutineNode {
  const id = createUuid();
  switch (kind) {
    case 'ai_agent':
      return { id, kind, output: 'aiResult', jsonOutput: false };
    case 'send_mail':
      return { id, kind, output: 'mailResult' };
    case 'reply_chat':
      return { id, kind, output: 'chatResult' };
    case 'http':
      return { id, kind, method: 'GET', output: 'httpResult' };
    case 'task':
      return {
        id,
        kind,
        title: '跟进新需求',
        priority: 'normal',
        actionType: 'internal',
        dueHours: 24,
      };
    case 'delay':
      return { id, kind, minutes: 15 };
    case 'extract':
      return { id, kind, field: 'name', output: 'customer' };
    case 'script':
      return { id, kind, output: 'result' };
    case 'html':
      return { id, kind, field: 'html', output: 'text' };
    case 'condition':
      return { id, kind, field: 'name', operator: 'present' };
  }
}

export function actionIssue(node: RoutineNode, trigger: RoutineTrigger) {
  switch (node.kind) {
    case 'ai_agent':
      if (!node.instruction?.trim()) return '请填写希望 AI 完成的任务';
      if (node.instruction.includes('{{')) return '指令中不能插入字段，请放到下方的输入内容中';
      if (new TextEncoder().encode(node.instruction).byteLength > 4000)
        return '指令不能超过 4000 字节';
      if (!node.body?.trim()) return '请填写要处理的内容，或插入上一步的字段';
      if (node.body.length > 32000 || new TextEncoder().encode(node.body).byteLength > 32768)
        return '输入内容最多 32000 字且不能超过 32 KiB';
      break;
    case 'send_mail':
      if (!node.mailAccountId) return '请选择发件邮箱';
      if (!node.to?.trim() || node.to.length > 320 || /[,;<>]/.test(node.to))
        return '请填写一个收件邮箱';
      if (!node.subject?.trim() || node.subject.length > 255) return '请填写邮件主题，最多 255 字';
      if (!node.body?.trim() || node.body.length > 16000) return '请填写邮件正文，最多 16000 字';
      break;
    case 'reply_chat':
      if (trigger.kind !== 'chat') return '回复聊天消息必须由收到聊天消息触发';
      if (!node.body?.trim() || node.body.length > 2000) return '请填写回复内容，最多 2000 字';
      break;
    case 'http': {
      if (
        !node.url ||
        node.url.length > 2048 ||
        !/^https:\/\/[\w.-]+\.[a-z\d-]+([/?]|$)/i.test(node.url)
      )
        return '请填写固定公网域名的 HTTPS 地址';
      if (node.body?.trim()) {
        if (node.method === 'GET') return 'GET 请求不能包含正文';
        if (new TextEncoder().encode(node.body).byteLength > 32768)
          return '请求正文不能超过 32 KiB';
        try {
          JSON.parse(node.body);
        } catch {
          return '请填写有效 JSON，变量需放在字符串内';
        }
      }
      break;
    }
    default:
      return;
  }
  if (!node.output || !/^[\p{L}\p{N}_-]+$/u.test(node.output))
    return '请填写输出字段名，可使用文字、数字、下划线或短横线';
}

export function arrange(def: RoutineDefinition): RoutineDefinition {
  return { ...def, nodes: def.nodes.map(({ x, y, ...node }) => node) };
}

// Inserting a step changes its descendants' columns. Carry their manual offsets
// along, so the new step does not occupy the same position as the old one.
function relayout(previous: RoutineDefinition, next: RoutineDefinition): RoutineDefinition {
  if (!previous.nodes.some((node) => node.x != null || node.y != null)) return next;
  const before = positions(arrange(previous));
  const after = positions(arrange(next));
  return {
    ...next,
    nodes: next.nodes.map((node) => {
      const from = before.get(node.id);
      const to = after.get(node.id);
      if (!from || !to) return node;
      return {
        ...node,
        x: node.x == null ? node.x : node.x + to.x - from.x,
        y: node.y == null ? node.y : node.y + to.y - from.y,
      };
    }),
  };
}

function connect(def: RoutineDefinition, outlet: Outlet, target: string): RoutineDefinition {
  if (outlet.id === entry.id) return { ...def, first: target };
  return {
    ...def,
    nodes: def.nodes.map((step) =>
      step.id === outlet.id ? { ...step, [outlet.port]: target } : step,
    ),
  };
}

export function nextAt(def: RoutineDefinition, outlet: Outlet) {
  return outlet.id === entry.id
    ? def.first
    : def.nodes.find((n) => n.id === outlet.id)?.[outlet.port];
}

// Only fields produced by ancestors are available on this path.
export function previousOutputs(
  def: RoutineDefinition,
  id: string,
  preview?: RoutinePreview,
  sample?: string,
) {
  const visited = new Set<string>();
  const outputs = new Map<string, string[]>();
  const objects = new Set<string>();
  const input = sample ? parseExample(sample) : undefined;
  let cursor = id;
  while (!visited.has(cursor)) {
    visited.add(cursor);
    const parent = def.nodes.find((node) => node.next === cursor || node.otherwise === cursor);
    if (!parent) break;
    if (parent.output && !outputs.has(parent.output)) {
      let keys: string[] = [];
      if (parent.kind === 'send_mail') keys = ['status', 'jobId'];
      if (parent.kind === 'reply_chat') keys = ['status', 'messageId'];
      if (parent.kind === 'http') keys = ['status', 'body'];
      if (parent.kind === 'ai_agent') {
        keys = ['text'];
        if (parent.jsonOutput) {
          objects.add(parent.output + '.data');
          const data = input?.[parent.output]?.data;
          keys.push('data', ...previewKeys(data ?? { reply: '' }).map((key) => 'data.' + key));
        }
      }
      if (parent.kind === 'script') {
        const example = preview?.steps.find((step) => step.nodeId === parent.id)?.outputJson;
        const value = example == null ? undefined : parseExample(example);
        if (value && typeof value === 'object') objects.add(parent.output);
        keys = example == null ? ['summary'] : previewKeys(value);
      } else if (keys.length) {
        objects.add(parent.output);
      }
      outputs.set(parent.output, keys);
    }
    cursor = parent.id;
  }
  const all = [...outputs]
    .reverse()
    .flatMap(([output, keys]) => [output, ...keys.map((key) => output + '.' + key)]);
  return { all, text: all.filter((path) => !objects.has(path)) };
}

function parseExample(sample: string): Record<string, { data?: unknown } | undefined> | undefined {
  try {
    return JSON.parse(sample);
  } catch {
    return undefined;
  }
}

function previewKeys(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value)
    .filter((key) => /^[\p{L}\p{N}_-]+$/u.test(key))
    .slice(0, 12);
}

export function insert(def: RoutineDefinition, outlet: Outlet, node: RoutineNode) {
  const step = { ...node, next: nextAt(def, outlet) };
  return relayout(def, connect({ ...def, nodes: [...def.nodes, step] }, outlet, node.id));
}

export function remove(def: RoutineDefinition, node: RoutineNode): RoutineDefinition {
  if ((node.next && node.otherwise) || def.nodes.length === 1) return def;
  const child = node.next ?? node.otherwise;
  return relayout(def, {
    ...def,
    first: node.id === def.first && child ? child : def.first,
    nodes: def.nodes
      .filter((n) => n.id !== node.id)
      .map((n) => ({
        ...n,
        next: n.next === node.id ? child : n.next,
        otherwise: n.otherwise === node.id ? child : n.otherwise,
      })),
  });
}

// Only a vacant branch may take a subtree, and never from its own ancestry.
export function reparent(def: RoutineDefinition, outlet: Outlet, target: string) {
  if (outlet.id === entry.id || target === def.first || nextAt(def, outlet)) return def;
  const parentOf = (id: string) =>
    def.nodes.find((node) => node.next === id || node.otherwise === id);
  const previous = parentOf(target);
  if (!previous) return def;
  let cursor: string | undefined = outlet.id;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === target || seen.has(cursor)) return def;
    seen.add(cursor);
    cursor = parentOf(cursor)?.id;
  }
  const detached = {
    ...def,
    nodes: def.nodes.map((node) =>
      node === previous ? { ...node, [node.next === target ? 'next' : 'otherwise']: null } : node,
    ),
  };
  return relayout(def, connect(detached, outlet, target));
}

export function positions(def: RoutineDefinition) {
  const byId = new Map(def.nodes.map((step) => [step.id, step]));
  const result = new Map<string, { x: number; y: number }>();
  const seen = new Set<string>();
  let row = 0;
  // Give each leaf one lane and center the parent between the two branches.
  function place(id: string, depth: number): number {
    const node = byId.get(id);
    if (!node || seen.has(id)) return row++;
    seen.add(id);
    const top = node.next ? place(node.next, depth + 1) : row++;
    const bottom = node.otherwise ? place(node.otherwise, depth + 1) : top;
    const middle = (top + bottom) / 2;
    result.set(id, { x: node.x ?? depth * 232, y: node.y ?? middle * 200 });
    return middle;
  }
  result.set(entry.id, { x: 0, y: place(def.first, 1) * 200 });
  return result;
}
