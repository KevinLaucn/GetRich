// Local demo transport. Replace this adapter, not the UI, when a real AI endpoint exists.
import { quotes, people, type DemoQuote, type DemoPerson } from './demo-records.ts';
import { dashboardSummary } from './dashboard.ts';

export type AssistantPlanKind =
  | 'orders'
  | 'inventory'
  | 'quotes'
  | 'contacts'
  | 'traffic'
  | 'overview';

export interface AssistantPlanInput {
  question?: string;
  route?: string;
  files?: Array<{ name: string }>;
}

export interface AssistantRecord {
  id: string;
  name: string;
  status: string;
  page: string;
  detail: string;
}

export interface AssistantPlanResult {
  title: string;
  page?: string;
  steps: string[];
  text: string;
  records: AssistantRecord[];
}

export type AssistantStreamEvent =
  | { type: 'step'; index: number; steps: string[] }
  | { type: 'start'; steps: string[] }
  | { type: 'delta'; text: string }
  | { type: 'result'; title: string; records: AssistantRecord[]; page?: string };

export interface StreamAssistantReplyOptions extends AssistantPlanInput {
  signal?: AbortSignal;
  attempt?: number;
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function assistantPlan({
  question = '',
  route = 'home',
  files = [],
}: AssistantPlanInput): AssistantPlanResult {
  const q = question.trim();
  let kind: AssistantPlanKind = 'overview';
  if (/库存|补货|缺货/.test(q)) kind = 'inventory';
  else if (/报价|询价|校样/.test(q)) kind = 'quotes';
  else if (/订单|发货|生产/.test(q)) kind = 'orders';
  else if (/访客|销售|进账|经营/.test(q)) kind = 'traffic';
  else if (/客户|联系人/.test(q)) kind = 'contacts';
  else if (
    route === 'inventory' ||
    route === 'quotes' ||
    route === 'orders' ||
    route === 'traffic' ||
    route === 'contacts'
  ) {
    kind = route;
  }

  const pending = quotes.filter((row) => row.status === '待报价');
  const record = (
    row: DemoQuote | DemoPerson,
    page: string,
    detail: string,
  ): AssistantRecord => ({
    id: row.id,
    name: row.name,
    status: row.status,
    page,
    detail,
  });
  const plans: Record<AssistantPlanKind, AssistantPlanResult> = {
    orders: {
      title: '订单数据未接入',
      steps: ['检查订单来源'],
      text: '工作台目前没有接入订单数据，无法查看发货、生产进度或成交金额。首页模拟模式可预览订单总览，不代表真实成交。',
      records: [],
    },
    inventory: {
      title: '库存数据未接入',
      steps: ['检查库存来源'],
      text: '工作台目前没有库存数据，无法判断库存余量或补货需求。',
      records: [],
    },
    quotes: {
      title: '询价与校样跟进',
      page: 'quotes',
      steps: ['读取本地询价样例', '核对报价与校样状态', '整理待跟进记录'],
      text: `目前有 ${pending.length} 条新询价待报价：白汐设计的方形烫金名片。另外，山岚设计事务所的棉纸名片正在等校样确认。\n\n可以先确认纸张、数量和边缘工艺，再回复报价。这里只展示样例，不会向客户发送消息。`,
      records: pending.map((row) =>
        record(row, 'quotes', `${row.customer} · ${row.channel} · ${row.due}`),
      ),
    },
    contacts: {
      title: '客户',
      page: 'contacts',
      steps: ['读取本地客户样例', '整理沟通渠道', '关联可查看的客户'],
      text: `当前有 ${people.length} 位演示客户。可以从白汐设计的询价与山岚设计事务所的校样开始跟进。\n\n客户渠道与备注见下方卡片；这里不会访问真实通讯录或联系客户。`,
      records: people.map((row) => record(row, 'contacts', row.channel)),
    },
    traffic: {
      title: '访客数据未接入',
      steps: ['检查访客来源'],
      text: '工作台目前没有接入独立站访客数据，无法查看访客数量或趋势。',
      records: [],
    },
    overview: {
      title: '今天的运营重点',
      page: 'home',
      steps: ['读取本地询价样例', '整理下一步查看入口'],
      text: `还有 ${pending.length} 条演示询价待报价。工作台尚未接入订单、库存或访客数据。你可以在「询价与报价」查看演示记录，也可以继续问客户跟进情况。`,
      records: pending.map((row) => record(row, 'quotes', row.customer)),
    },
  };
  let plan = plans[kind];
  if (route === 'home' && /经营|渠道|汇总/.test(q)) {
    const summary = dashboardSummary('近 7 天');
    plan = {
      title: '近 7 天经营总览',
      page: 'home',
      steps: ['检查订单数据来源', '分开核对沟通积压与表单'],
      text: `真实订单数据尚未接入，首页订单总览中的模拟数据不代表真实成交。\n\n当前有 ${summary.communicationGroups[0].items.length} 条邮件待我回复、${summary.communicationGroups[1].items.length} 条已报价等待客户回复；这些积压不受日期筛选影响。近 7 天独立站新提交 ${summary.formCount} 份表单，与邮件等待回复分别计数。以上为本地演示数据。`,
      records: [],
    };
  }
  if (!files.length) return plan;
  return {
    ...plan,
    text: `已记录附件：${files.map((file) => file.name).join('、')}。当前仅模拟附件流程，不读取或上传文件内容。\n\n${plan.text}`,
  };
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const aborted = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) return aborted();
    signal?.addEventListener('abort', aborted, { once: true });
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }, ms);
  });
}

export async function* streamAssistantReply({
  signal,
  attempt = 0,
  delay = abortableDelay,
  ...input
}: StreamAssistantReplyOptions): AsyncGenerator<AssistantStreamEvent, void, unknown> {
  const plan = assistantPlan(input);
  for (let index = 0; index < plan.steps.length; index++) {
    await delay(350, signal);
    yield { type: 'step', index, steps: plan.steps };
  }
  if (/模拟失败|模拟错误/.test(input.question ?? '') && attempt === 0) {
    throw new Error('模拟连接中断，请重试。不会发送网络请求。');
  }
  yield { type: 'start', steps: plan.steps };
  const characters = Array.from(plan.text);
  for (let index = 0; index < characters.length; index += 5) {
    await delay(40, signal);
    yield { type: 'delta', text: characters.slice(index, index + 5).join('') };
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  yield { type: 'result', title: plan.title, records: plan.records, page: plan.page };
}
