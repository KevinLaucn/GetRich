import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canScheduleAt,
  maxScheduleDelay,
  scheduleChoices,
  scheduleInstant,
} from '../../app/frontend/src/lib/scheduled-send.ts';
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

test('send presets follow the configured calendar across a year boundary', () => {
  const now = new Date('2026-12-31T18:35:00Z');
  const choices = scheduleChoices(now, 'Asia/Kathmandu');
  assert.deepEqual(choices.map(({ key, at }) => [key, new Date(at).toISOString()]), [
    ['hour', '2026-12-31T19:35:00.000Z'],
    ['tomorrow', '2027-01-02T03:15:00.000Z'],
    ['afternoon', '2027-01-02T08:15:00.000Z'],
    ['monday', '2027-01-04T03:15:00.000Z'],
  ]);
  const sunday = scheduleChoices(new Date('2026-12-20T12:00:00Z'), 'Europe/Paris');
  assert.equal(sunday.filter(({ at }) => at === Date.parse('2026-12-21T08:00Z')).length, 1);
});

test('scheduled send rejects skipped minutes and preserves the second occurrence when editing', () => {
  const zone = 'America/New_York';
  assert.equal(scheduleInstant('2026-03-08', '02:30', zone), null);
  assert.equal(scheduleInstant('2026-03-08', '03:15', zone), Date.parse('2026-03-08T07:15Z'));
  assert.equal(scheduleInstant('2026-11-01', '01:30', zone), Date.parse('2026-11-01T05:30Z'));
  const second = Date.parse('2026-11-01T06:30:42Z');
  assert.equal(scheduleInstant('2026-11-01', '01:30', zone, second), second);
  assert.equal(scheduleInstant('2026-02-29', '13:00', zone), null);
  assert.equal(scheduleInstant('2026-12-15', '24:00', zone), null);
});

test('editing a repeated hour keeps the original UTC offset as the minute changes', () => {
  const zone = 'America/New_York';
  const before = Date.parse('2027-11-07T04:00Z');
  const first = Date.parse('2027-11-07T05:30:42.500Z');
  const second = Date.parse('2027-11-07T06:30:42.500Z');
  assert.equal(scheduleInstant('2027-11-07', '01:35', zone, second, before), Date.parse('2027-11-07T06:35Z'));
  assert.equal(scheduleInstant('2027-11-07', '01:35', zone, first, before), Date.parse('2027-11-07T05:35Z'));
  assert.equal(scheduleInstant('2027-11-07', '01:25', zone, second, before), Date.parse('2027-11-07T06:25Z'));
  assert.equal(scheduleInstant('2027-11-07', '02:00', zone, first, before), Date.parse('2027-11-07T07:00Z'));
  // Keep an edit to the first occurrence explicit: the window check must
  // reject a past minute rather than silently advancing it by an hour.
  const between = Date.parse('2027-11-07T05:27Z');
  assert.equal(canScheduleAt(scheduleInstant('2027-11-07', '01:25', zone, first, between), between), false);
});

test('a partial-hour fold preserves the original offset only while it exists', () => {
  const zone = 'Australia/Lord_Howe';
  const before = Date.parse('2027-04-03T14:00Z');
  const second = Date.parse('2027-04-03T15:10Z');
  assert.equal(scheduleInstant('2027-04-04', '01:45', zone, second, before), Date.parse('2027-04-03T15:15Z'));
  assert.equal(scheduleInstant('2027-04-04', '01:25', zone, second, before), Date.parse('2027-04-03T14:25Z'));
});

test('a new reservation can use the remaining occurrence after the first one expires', () => {
  const zone = 'America/New_York';
  const first = Date.parse('2027-11-07T05:35Z');
  const second = Date.parse('2027-11-07T06:35Z');
  const pick = now => scheduleInstant('2027-11-07', '01:35', zone, undefined, now);
  assert.equal(pick(first - 1), first);
  assert.equal(pick(first), second);
  assert.equal(pick(second - 1), second);
  assert.equal(canScheduleAt(pick(second), second), false);
});

test('the shared scheduling window excludes invalid, expired or overly distant instants', () => {
  const now = Date.parse('2026-12-31T18:35:00Z');
  assert.equal(canScheduleAt(now + 1, now), true);
  assert.equal(canScheduleAt(now + maxScheduleDelay, now), true);
  for (const value of [null, undefined, NaN, Infinity, now, now - 1, now + maxScheduleDelay + 1]) {
    assert.equal(canScheduleAt(value, now), false);
  }
});

test('rescheduling across hours within a two-hour fold keeps the original occurrence', () => {
  const zone = 'Antarctica/Troll';
  const day = '2027-10-31';
  const before = Date.parse('2027-10-30T22:00Z');
  const first = Date.parse('2027-10-30T23:30:42Z');
  const second = Date.parse('2027-10-31T01:30:42Z');
  assert.equal(scheduleInstant(day, '01:30', zone, second, before), second);
  assert.equal(scheduleInstant(day, '02:30', zone, first, before), Date.parse('2027-10-31T00:30Z'));
  assert.equal(scheduleInstant(day, '02:30', zone, second, before), Date.parse('2027-10-31T02:30Z'));
  // After the fold, the old offset is invalid and normal resolution finds the unique time.
  assert.equal(scheduleInstant(day, '03:30', zone, first, before), Date.parse('2027-10-31T03:30Z'));
});
