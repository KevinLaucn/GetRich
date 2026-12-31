import assert from 'node:assert/strict';
import test from 'node:test';
import { createMailSendQueue } from '../../app/frontend/src/features/mail/mail-send-queue.ts';
import { defaultMailSignature } from '../../app/frontend/src/features/mail/mail-send-identity.ts';

function fixture() {
  const timers = new Map();
  const calls = [];
  let sequence = 0;
  const queue = createMailSendQueue({
    setTimer(run) { timers.set(++sequence, run); return sequence; },
    clearTimer(id) { timers.delete(id); },
  });
  function enqueue(key, options = {}) {
    return queue.schedule({
      key, delay: 5000, draft: { key },
      send: async () => { calls.push(key); },
      ...options,
    });
  }
  async function fire(id) {
    const pending = timers.get(id);
    timers.delete(id);
    await pending?.();
  }
  return { queue, enqueue, fire, calls };
}

test('a recovered future reservation leaves confirmation immediately without an undo timer', async () => {
  const { createMailConfirmation } = await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  const pending = { state: 'pending', undoUntil: new Date(46 * 86_400_000).toISOString() };
  const poll = createMailConfirmation({
    scheduled: true, signal: new AbortController().signal, current: () => true, online: () => true,
    read: async () => pending, now: () => 0, wait: () => assert.fail('unexpected pending poll'),
  });
  assert.equal(await poll.run(() => assert.fail('unexpected background warning')), pending);
});

test('two accepted messages keep independent timers and each sends only once', async () => {
  const { enqueue, calls, fire } = fixture();
  enqueue('A');
  enqueue('B');
  assert.equal(enqueue('B'), null);
  await fire(1);
  await fire(2);
  await fire(1);
  assert.deepEqual(calls, ['A', 'B']);
});

test('undo A leaves B scheduled and restores only A without replacing an open draft', async () => {
  const { enqueue, calls, fire, queue } = fixture();
  const attachment = { name: 'proof.txt' };
  const draftA = { key: 'A', accountId: 'box-A', draft: { body: 'proof', localAttachments: [attachment] } };
  const undo = enqueue('A', { draft: draftA });
  enqueue('B');
  assert.equal(queue.hasPending('A'), true);
  assert.equal(queue.hasPending('B'), true);
  assert.equal(queue.hasPending('unrelated'), false);
  assert.equal(undo(), true);
  assert.equal(queue.hasPending('A'), false);
  assert.equal(queue.hasPending('B'), true);
  assert.equal(queue.hasPending(), true);
  assert.equal(undo(), false);
  assert.deepEqual(queue.snapshot(), [draftA]); // No composer setter is captured by the queue.
  await fire(1);
  await fire(2);
  assert.deepEqual(calls, ['B']);
  assert.equal(queue.takeDraft(), draftA);
  assert.deepEqual(queue.snapshot(), []);
});

test('undo no longer works once the send request has started', async () => {
  const { enqueue, fire, queue } = fixture();
  let finish;
  let toastCanUndo = true;
  const undo = enqueue('A', {
    onStart() { toastCanUndo = false; },
    send: () => new Promise((resolve) => { finish = resolve; }),
  });
  const running = fire(1);
  assert.equal(toastCanUndo, false);
  assert.equal(undo(), false);
  assert.deepEqual(queue.snapshot(), []);
  finish();
  await running;
  assert.equal(queue.hasPending(), false);
});

test('confirmed server undo may restore an editable draft after local polling starts', async () => {
  const { enqueue, fire, queue } = fixture();
  let finish;
  const draft = { key: 'A', body: 'proof' };
  const undo = enqueue('A', {
    draft,
    send: () => new Promise((resolve) => { finish = resolve; }),
    onSuccess: () => assert.fail('A late poll must not replace authoritative cancellation'),
  });
  const running = fire(1);
  assert.equal(undo(), false);
  assert.equal(undo(true), true);
  assert.deepEqual(queue.snapshot(), [draft]);
  assert.equal(undo(true), false);
  finish();
  await running;
});

test('route subscribers may detach; session shutdown cancels delayed work and suppresses stale outcomes', async () => {
  const { enqueue, calls, fire, queue } = fixture();
  const leaveRoute = queue.subscribe(() => assert.fail('no draft state change expected'));
  enqueue('A');
  leaveRoute();
  await fire(1);
  assert.deepEqual(calls, ['A']);
  let finish;
  let dismissed = 0;
  enqueue('B', {
    send: () => new Promise((resolve) => { finish = resolve; }),
    onSuccess: () => assert.fail('old session result should not surface'),
    onFinish: () => { dismissed++; },
  });
  const running = fire(2);
  enqueue('C', { onFinish: () => { dismissed++; } });
  queue.deactivate();
  assert.equal(dismissed, 2);
  assert.equal(queue.hasPending(), false);
  await fire(3);
  finish();
  await running;
  assert.deepEqual(calls, ['A']);
});

test('uncertain send recovery is one-shot and can preserve the original request id', async () => {
  const { enqueue, fire, queue } = fixture();
  let recover;
  enqueue('A', {
    send() { throw new Error('network unavailable'); },
    onFailure(_error, restore) { recover = restore; },
  });
  await fire(1);
  const payload = { requestKey: 'A' };
  recover({ key: 'A', retryPayload: payload });
  recover({ key: 'duplicate' });
  assert.equal(queue.takeDraft().retryPayload, payload);
  assert.equal(queue.takeDraft(), undefined);
});

test('automatic signature follows the selected sender and sender presets', () => {
  const a = { signatureHtml: '<p>A</p>' };
  const b = { signatureHtml: '<p>B</p>', defaultReplySignature: false };
  assert.equal(defaultMailSignature(a, 'new'), '<p>A</p>');
  assert.equal(defaultMailSignature(b, 'new'), '<p>B</p>');
  assert.equal(defaultMailSignature(b, 'reply'), null);
  assert.equal(defaultMailSignature({ ...a, defaultNewSignature: false }, 'new'), null);
  assert.equal(defaultMailSignature(undefined, 'new'), null);
});

test('confirmation enters low-frequency after 90 seconds, observes terminal state without another dispatch', async () => {
  const { createMailConfirmation } = await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  let time = 0; const waits = [], reads = [], background = [];
  const controller = new AbortController();
  const poll = createMailConfirmation({
    read: async () => {
      reads.push(time);
      return { state: time >= 150_000 ? 'sent' : 'pending' };
    },
    now: () => time, current: () => true, online: () => true, signal: controller.signal,
    wait: async ms => { waits.push(ms); time += ms; },
  });
  assert.equal((await poll.run(reason=>background.push(reason))).state, 'sent');
  assert.deepEqual(background,['pending']);
  assert.ok(waits.includes(30_000));
  assert.ok(reads.filter(t=>t>=90_000).length <= 4, 'background confirmation should use a 30s cadence');
});

test('explicit unconfirmed and accepted/archive-pending continue read-only until authoritative outcome', async () => {
  const { createMailConfirmation } = await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  let time=0, n=0; const waits=[], reasons=[];
  const controller=new AbortController();
  const poll=createMailConfirmation({
    read: async()=> {
      n++;
      if(n===1) return {state:'unconfirmed'};
      if(n===2) return {state:'unconfirmed',errorCode:'send_accepted_reconciling'};
      if(n===3) return {state:'sent',errorCode:'mail_sent_archive_pending'};
      return {state:'sent',errorCode:'mail_sent_archive_failed'};
    },
    now:()=>time, current:()=>true, online:()=>true, signal:controller.signal,
    wait:async ms=>{time+=ms;waits.push(ms);},
  });
  assert.equal((await poll.run(r=>reasons.push(r))).errorCode,'mail_sent_archive_failed');
  assert.deepEqual(reasons,['unconfirmed','accepted_reconciling','archive_pending']);
  assert.deepEqual(waits,[30_000,30_000,30_000]);
});

test('background confirmation is not an unload blocker; route reentry adopts terminal handlers and does not duplicate GET', async () => {
  const { enqueue,fire,queue }=fixture();
  const seen=[]; let finish, wakes=0, polls=0;
  enqueue('A',{
    send: low => {
      polls++; low('pending');
      return new Promise(resolve=>{finish=resolve;});
    },
    wake:()=>wakes++,
    onSuccess:()=>assert.fail('old view must not handle terminal after reentry'),
  });
  const pending=fire(1);
  assert.equal(queue.hasPending(),false);
  assert.equal(queue.hasPending('A'),true);
  assert.equal(queue.isBackground('A'),true, 'background draft may open in check-only mode');
  assert.equal(enqueue('A',{
    adoptExisting:true,
    send:()=>assert.fail('adoption cannot start another status request'),
    onBackground:r=>seen.push(r),
    onSuccess:r=>seen.push(r),
  }),null);
  assert.equal(queue.wake('A'),true);
  assert.equal(wakes,1);
  finish('sent');
  await pending;
  assert.deepEqual(seen,['pending','sent']);
  assert.equal(polls,1);
  assert.equal(queue.hasPending('A'),false);
  assert.equal(queue.isBackground('A'),false);
});

test('retired account aborts background confirmation without terminal callback', async () => {
  const { createMailConfirmation }=await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  const {enqueue,fire,queue}=fixture();
  const controller=new AbortController();
  let finish, calls=0;
  const poll=createMailConfirmation({
    read:()=>{calls++;return new Promise(resolve=>{finish=resolve;});},
    signal:controller.signal,online:()=>true,current:()=>!controller.signal.aborted,
  });
  enqueue('A',{
    send: mark=>poll.run(mark,true),
    onSuccess:()=>assert.fail('old account cannot update current UI'),
    onFinish:()=>controller.abort(),
  });
  const running=fire(1);
  assert.equal(queue.hasPending(),false);
  queue.deactivate();
  finish({state:'sent'});
  await running;
  assert.equal(calls,1);
  assert.equal(queue.hasPending('A'),false);
});

test('authoritative release retires an unresolved watcher without dispatch, reopening or a late status update', async () => {
  const {enqueue,fire,queue}=fixture();
  let finish, aborted=0;
  enqueue('recovery-key',{
    send: low=>{ low('pending'); return new Promise(resolve=>{finish=resolve;}); },
    onFinish:()=>aborted++,
    onSuccess:()=>assert.fail('released intent must ignore a stale poll'),
  });
  const running=fire(1);
  queue.retire('recovery-key');
  assert.equal(aborted,1);
  assert.equal(queue.hasPending('recovery-key'),false);
  assert.deepEqual(queue.snapshot(),[]);
  finish({state:'sent'});
  await running;
});

test('durable negative admission is exact, never inferred from error names or malformed successful proof', async () => {
  const { isRejectedMailAdmission } = await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  const proof = { sent:false, state:'cancelled', jobId:'server-job', admissionRejected:true, rejectedRequestKey:'key-A', errorCode:'mail_draft_not_found' };
  assert.equal(isRejectedMailAdmission(proof,'key-A'),true);
  for (const invalid of [
    { ...proof, rejectedRequestKey:'key-B' },{ ...proof, state:'pending' },{ ...proof, sent:true },
    { ...proof, admissionRejected:false },{ ...proof, jobId:undefined },{ ...proof, errorCode:null },
    { code:'mail_draft_not_found', status:404 },{ code:'invalid_response', status:500 },new Error('network'),
  ]) assert.equal(isRejectedMailAdmission(invalid,'key-A'),false);
});

test('exact 404 is bounded and release requires durable server proof (fake clock)', async () => {
  const { createMailConfirmation } = await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  for (const outcome of [false,true,'throws']) {
    const controller=new AbortController(); const reads=[],reasons=[],releases=[]; let now=0;
    const poll=createMailConfirmation({
      signal:controller.signal, current:()=>true, online:()=>true, now:()=>now,
      read:async()=>{reads.push(now);throw Object.assign(new Error('not found'),{status:404,code:'not_found'});},
      wait:async ms=>{now+=ms;},
      releaseMissing:async()=>{releases.push(now);assert.equal(reads.length,3);if(outcome==='throws')throw new Error('network');return outcome;},
    });
    const result=await poll.run(r=>reasons.push(r),true);
    assert.deepEqual(reads,[0,30000,60000]); assert.deepEqual(releases,[60000]);
    if(outcome===true)assert.deepEqual(result,{state:'not_admitted'});
    else {assert.equal(result,null);assert.deepEqual(reasons,['pending','missing']);}
  }
});

test('network/500/invalid response interrupts missing streak, later admitted status wins', async () => {
  const { createMailConfirmation } = await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  const missing={status:404,code:'not_found'}, problems=[missing,missing,{status:503,code:'not_found'},missing,{status:404,code:'invalid_response'},missing,new Error('network'),missing];
  let time=0, reads=0;
  const poll=createMailConfirmation({signal:new AbortController().signal,current:()=>true,online:()=>true,now:()=>time,
    read:async()=>{const issue=problems[reads++];if(issue)throw issue;return {state:'sent'};},
    wait:async ms=>{time+=ms;},releaseMissing:async()=>assert.fail('not safe'),
  });
  assert.equal((await poll.run(()=>{},true)).state,'sent');assert.equal(reads,9);
});

test('scope cancellation during release suppresses proof from retired login', async () => {
  const { createMailConfirmation }=await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  const controller=new AbortController(); let time=0;
  const poll=createMailConfirmation({signal:controller.signal,current:()=>!controller.signal.aborted,online:()=>true,now:()=>time,
    read:async()=>{throw {status:404,code:'not_found'};},wait:async ms=>{time+=ms;},
    releaseMissing:async()=>{controller.abort();return true;},
  });
  assert.equal(await poll.run(()=>{},true),null);
});

test('definite queued retry displays recovery reason but never releases or dispatches', async () => {
  const { createMailConfirmation } = await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  let n = 0, releases = 0;
  const reasons = [];
  const controller = new AbortController();
  const poll = createMailConfirmation({
    read: async () => ++n === 1 ? { state: 'pending', errorCode: 'provider_limit' } :
      n === 2 ? { state: 'pending', errorCode: 'database_unavailable' } : { state: 'sent' },
    signal: controller.signal, current: () => true, online: () => true, wait: async () => {},
    releaseMissing: async () => { releases++; return false; },
  });
  assert.equal((await poll.run(reason => reasons.push(reason))).state, 'sent');
  assert.deepEqual(reasons, ['waiting_provider_limit','waiting_database']);
  assert.equal(releases,0);
});

test('terminal accepted and unknown evidence stop read-only polling without releasing the intent', async () => {
  const { createMailConfirmation } = await import('../../app/frontend/src/features/mail/mail-send-confirmation.ts');
  for (const errorCode of ['send_accepted_unconfirmed', 'send_unconfirmed']) {
    let reads = 0, releases = 0;
    const expected = { state: 'unconfirmed', errorCode };
    const poll = createMailConfirmation({
      read: async () => { reads++; return expected; },
      current: () => true, online: () => true, signal: new AbortController().signal,
      wait: async () => { throw new Error('terminal must not keep polling'); },
      releaseMissing: async () => { releases++; return true; },
    });
    assert.equal(await poll.run(() => {}), expected);
    assert.equal(reads, 1);
    assert.equal(releases, 0);
  }
});
