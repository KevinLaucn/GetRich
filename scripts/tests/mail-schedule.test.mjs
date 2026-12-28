import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dueLocalMail,
  formatLocalSchedule,
  localScheduleDate,
  mailScheduleChoices,
  scheduledFolder,
  utcOffsetLabel,
} from '../../app/frontend/src/features/mail/mail-schedule.ts';

test('scheduled dates are local and only due, scheduled messages move to sent', () => {
  const now = new Date(2026, 11, 12, 7, 5);
  const [later, tomorrow] = mailScheduleChoices(now);
  assert.equal(new Date(later.at).getHours(), 8);
  assert.equal(new Date(tomorrow.at).getDate(), 13);
  assert.equal(new Date(tomorrow.at).getHours(), 9);
  const draft = { folder: '草稿', scheduleAt: 1 };
  const due = { folder: scheduledFolder, scheduleAt: later.at };
  const future = { folder: scheduledFolder, scheduleAt: tomorrow.at };
  const input = [due, future, draft];
  assert.equal(dueLocalMail(input, now.getTime(), {}), input);
  const sent = dueLocalMail(input, later.at, { clock: '08:05' });
  assert.deepEqual(sent, [{ folder: '已发送', scheduleAt: null, clock: '08:05' }, future, draft]);
  assert.equal(dueLocalMail(sent, later.at, {}), sent);
});

test('custom local time validates both fields and formats its offset', () => {
  const day = new Date(2026, 11, 15);
  const date = localScheduleDate(day, '9', '07');
  assert.equal(date.getDate(), 15);
  assert.equal(date.getHours(), 9);
  assert.equal(date.getMinutes(), 7);
  assert.match(formatLocalSchedule(date), /09:07.*UTC/);
  assert.equal(localScheduleDate(day, '24', '00'), null);
  assert.equal(localScheduleDate(day, '10', '60'), null);
  assert.equal(localScheduleDate(day, '', '00'), null);
  assert.equal(utcOffsetLabel(480), 'UTC+8');
  assert.equal(utcOffsetLabel(330), 'UTC+5:30');
  assert.equal(utcOffsetLabel(-210), 'UTC−3:30');
});

test('one-hour send delay is elapsed time across a fall-back transition', () => {
  const previousTZ = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    // The first 01:30 is in daylight time. One hour later is 01:30 in standard time.
    const now = new Date('2026-11-01T05:30:00Z');
    const [hour, tomorrow] = mailScheduleChoices(now);
    assert.equal(new Date(hour.at).toISOString(), '2026-11-01T06:30:00.000Z');
    assert.equal(new Date(tomorrow.at).toISOString(), '2026-11-02T14:00:00.000Z');
    const input = [{ folder: scheduledFolder, scheduleAt: hour.at }];
    assert.equal(dueLocalMail(input, hour.at - 1, {}), input);
    assert.equal(dueLocalMail(input, hour.at, {})[0].folder, '已发送');
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});
