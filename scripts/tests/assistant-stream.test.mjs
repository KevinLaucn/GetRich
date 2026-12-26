import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assistantPlan,
  abortableDelay,
  streamAssistantReply,
} from '../../app/frontend/src/services/assistant-demo.ts';

const immediate = async (_, signal) => signal?.throwIfAborted();

test('stream reports work, yields multiple deltas, then enables record actions', async () => {
  const input = { question: '查看客户跟进情况', route: 'contacts', delay: immediate };
  const events = [];
  for await (const event of streamAssistantReply(input)) events.push(event);
  assert.deepEqual(
    events.slice(0, 3).map((event) => event.type),
    ['step', 'step', 'step'],
  );
  const start = events.findIndex((event) => event.type === 'start');
  const deltas = events.filter((event) => event.type === 'delta');
  assert(start > 0);
  assert(deltas.length > 5);
  assert.equal(deltas.map((event) => event.text).join(''), assistantPlan(input).text);
  assert.equal(events.at(-1).type, 'result');
  assert.equal(events.at(-1).records.length, 3);
  assert(events.at(-1).records.every((row) => row.page === 'contacts' && Boolean(row.status)));
});

test('removed order, inventory, and traffic data do not produce fixture records or page links', () => {
  for (const question of ['哪些库存需要补货？', '今天哪些订单要发货？', '最近的访客情况如何？']) {
    const plan = assistantPlan({ question, route: 'contacts' });
    assert.equal(plan.page, undefined);
    assert.deepEqual(plan.records, []);
    assert.match(plan.text, /没有|尚未/);
  }
});

test('cancelling mid-stream prevents completion and record actions', async () => {
  const controller = new AbortController();
  const seen = [];
  await assert.rejects(
    async () => {
      for await (const event of streamAssistantReply({
        question: '库存',
        signal: controller.signal,
        delay: immediate,
      })) {
        seen.push(event.type);
        if (event.type === 'delta') controller.abort();
      }
    },
    { name: 'AbortError' },
  );
  assert(seen.includes('delta'));
  assert(!seen.includes('result'));
});

test('a cancelled waiting step does not leave its long timer running', async () => {
  const controller = new AbortController();
  const waiting = abortableDelay(60_000, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await assert.rejects(abortableDelay(60_000, controller.signal), { name: 'AbortError' });
});

test('demo transport failure is recoverable on retry', async () => {
  const input = { question: '模拟失败', delay: immediate };
  await assert.rejects(async () => {
    for await (const event of streamAssistantReply(input)) void event;
  }, /模拟连接中断/);
  let final;
  for await (const event of streamAssistantReply({ ...input, attempt: 1 })) final = event;
  assert.equal(final.type, 'result');
});

test('attachment-only requests disclose metadata-only demo handling', () => {
  const plan = assistantPlan({ files: [{ name: '印刷说明.txt', size: 100 }], route: 'contacts' });
  assert.match(plan.text, /印刷说明.txt/);
  assert.match(plan.text, /不读取或上传/);
  assert.equal(plan.page, 'contacts');
});

test('removed quotation page does not return fixture records or page links', () => {
  const plan = assistantPlan({ question: '哪些询价还没报价？', route: 'home' });
  assert.equal(plan.page, undefined);
  assert.deepEqual(plan.records, []);
  assert.match(plan.text, /没有独立的询价报价记录/);
});
