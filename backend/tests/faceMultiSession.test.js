import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Several face Check In / Check Out sessions in a day.
 *
 * Pure engine tests: a day of face Check In / Check Out punches is worked
 * time = the sum of its sessions; older face days (IN, OUT, OUT, OUT) grade as
 * they always did; biometric and mixed days are graded first in / last out
 * exactly as before, which is what payroll (status, overtime) has always
 * read. Pinned to the production zone.
 */

process.env.TZ = 'Asia/Kolkata';

const { evaluateDay, faceSessions, startOfDay, summarizeMonth } = await import('../helpers/attendanceRules.helper.js');
const { punchTypeRefusal, punchDaySummary } = await import('../services/attendance/attendanceIngest.service.js');

const at = (date, time) => new Date(`${date}T${time}:00+05:30`);
const face = (date, time, direction) => ({ time: at(date, time), source: 'FACE', direction });
const door = (date, time, direction = 'UNKNOWN') => ({ time: at(date, time), source: 'BIOMETRIC', direction });

// 2026-12-15 is a Tuesday.
const TUESDAY = '2026-12-15';
const SHIFT = { startTime: '09:00', endTime: '18:00', breakMinutes: 30, weeklyOffs: [0] };
const NIGHT = { startTime: '22:00', endTime: '06:00', breakMinutes: 30, isNightShift: true, weeklyOffs: [0] };

const day = (punches, { date = TUESDAY, shift = SHIFT, policy = {} } = {}) =>
  evaluateDay({ date: startOfDay(at(date, '12:00')), punches, shift, policy });

/** The example from the request: three sessions, two 30-minute breaks. */
const THREE_SESSIONS = [
  face(TUESDAY, '09:00', 'IN'),
  face(TUESDAY, '11:00', 'OUT'),
  face(TUESDAY, '11:30', 'IN'),
  face(TUESDAY, '13:30', 'OUT'),
  face(TUESDAY, '14:00', 'IN'),
  face(TUESDAY, '18:00', 'OUT'),
];

describe('face sessions: worked time', () => {
  test('1. multiple cycles: every session counted, first IN and last OUT kept', () => {
    const result = day(THREE_SESSIONS);
    assert.equal(result.workedMinutes, 480);
    assert.equal(result.status, 'PRESENT');
    assert.equal(String(result.checkInAt), String(at(TUESDAY, '09:00')));
    assert.equal(String(result.checkOutAt), String(at(TUESDAY, '18:00')));
    assert.equal(result.punchCount, 6);
    assert.deepEqual(result.anomalies, []);
  });

  test('2-3. total duty is the sum of sessions; the breaks between them are not counted', () => {
    const single = day([face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '18:00', 'OUT')]);
    const sessions = day(THREE_SESSIONS);
    assert.equal(single.workedMinutes, 540, 'one session: first in to last out, as always');
    assert.equal(sessions.workedMinutes, 540 - 60, 'the two 30-minute breaks come off');
    assert.equal(sessions.breakMinutes, 60, 'the breaks actually taken');
    assert.equal(single.breakMinutes, 30, 'one session: the shift break, as before');
  });

  test('where the policy deducts the shift break, a punched break is never deducted twice', () => {
    const policy = { countBreakAsWorked: false };
    const single = day([face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '18:00', 'OUT')], { policy });
    assert.equal(single.workedMinutes, 510, 'one session: the 30-minute shift break deducted, as before');
    assert.equal(day(THREE_SESSIONS, { policy }).workedMinutes, 480, '60 minutes of breaks taken: nothing more deducted');
    const shortBreak = day(
      [face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '13:00', 'OUT'), face(TUESDAY, '13:10', 'IN'), face(TUESDAY, '18:00', 'OUT')],
      { policy },
    );
    assert.equal(shortBreak.workedMinutes, 240 + 290 - 20, 'a 10-minute break leaves 20 of the 30 to deduct');
  });

  test('late from the first Check In, early going from the last Check Out, overtime as before', () => {
    const late = day([face(TUESDAY, '09:40', 'IN'), face(TUESDAY, '12:00', 'OUT'), face(TUESDAY, '12:30', 'IN'), face(TUESDAY, '17:00', 'OUT')]);
    const lateDoor = day([door(TUESDAY, '09:40', 'IN'), door(TUESDAY, '17:00', 'OUT')]);
    assert.equal(late.lateMinutes, lateDoor.lateMinutes);
    assert.ok(late.lateMinutes > 0);
    assert.equal(late.earlyGoingMinutes, lateDoor.earlyGoingMinutes);
    assert.ok(late.earlyGoingMinutes > 0);

    // A long day with the lunch break punched earns what the same day at the door does.
    const long = day([face(TUESDAY, '08:00', 'IN'), face(TUESDAY, '12:00', 'OUT'), face(TUESDAY, '12:30', 'IN'), face(TUESDAY, '19:30', 'OUT')]);
    const longDoor = day([door(TUESDAY, '08:00', 'IN'), door(TUESDAY, '19:30', 'OUT')]);
    assert.equal(long.workedMinutes, 660, 'duty time: the two sessions');
    assert.ok(long.overtimeMinutes > 0);
    assert.equal(long.overtimeMinutes, longDoor.overtimeMinutes);
    assert.equal(long.status, longDoor.status);
  });

  test('punching out for the scheduled break grades the day exactly as not punching it', () => {
    const punched = day([face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '13:30', 'OUT'), face(TUESDAY, '14:00', 'IN'), face(TUESDAY, '18:00', 'OUT')]);
    const unpunched = day([face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '18:00', 'OUT')]);
    assert.equal(punched.workedMinutes, 510, 'duty time excludes the break');
    assert.equal(unpunched.workedMinutes, 540, 'one session: as always');
    for (const key of ['status', 'lateMinutes', 'earlyGoingMinutes', 'overtimeMinutes', 'compOffEarnedDays']) {
      assert.equal(punched[key], unpunched[key], key);
    }
  });

  test('breaks longer than the scheduled break count against the day, under the existing bars', () => {
    // 5 hours of sessions and a 4-hour break: graded on 5h + the 30-minute scheduled break.
    const short = day([face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '11:00', 'OUT'), face(TUESDAY, '15:00', 'IN'), face(TUESDAY, '18:00', 'OUT')]);
    const shortDoor = day([door(TUESDAY, '09:00', 'IN'), door(TUESDAY, '14:30', 'OUT')]);
    assert.equal(short.workedMinutes, 300);
    assert.equal(short.status, 'HALF_DAY');
    assert.equal(short.status, shortDoor.status, 'graded as the same working time at the door');
    assert.equal(day([face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '18:00', 'OUT')]).status, 'PRESENT');
  });

  test('forgot to check out: an open session stays open -- no Check Out is made up', () => {
    const open = day([face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '13:00', 'OUT'), face(TUESDAY, '14:00', 'IN')]);
    assert.equal(open.status, 'MISSING_PUNCH');
    assert.equal(open.checkOutAt, null);
    assert.ok(open.anomalies.includes('NO_CHECKOUT'));
    assert.equal(open.workedMinutes, 240, 'the completed session still counts');

    const onlyIn = day([face(TUESDAY, '09:20', 'IN')]);
    const onlyInDoor = day([door(TUESDAY, '09:20', 'IN')]);
    assert.deepEqual(
      { status: onlyIn.status, worked: onlyIn.workedMinutes, late: onlyIn.lateMinutes },
      { status: onlyInDoor.status, worked: onlyInDoor.workedMinutes, late: onlyInDoor.lateMinutes },
      'a lone Check In is exactly what it was before',
    );
  });

  test('8. night shift across midnight: sessions on the day the shift began', () => {
    const D = '2026-12-15';
    const N = '2026-12-16';
    const result = day([face(D, '22:00', 'IN'), face(N, '02:00', 'OUT'), face(N, '02:30', 'IN'), face(N, '06:00', 'OUT')], { shift: NIGHT });
    assert.equal(result.workedMinutes, 240 + 210);
    assert.equal(result.isNightShift, true);
    // The 30-minute punched break is the shift's own break: a full night, as at the door.
    const atDoor = day([door(D, '22:00', 'IN'), door(N, '06:00', 'OUT')], { shift: NIGHT });
    assert.equal(result.status, atDoor.status);
    assert.equal(result.overtimeMinutes, atDoor.overtimeMinutes);
    assert.equal(result.lateMinutes, 0);
    assert.equal(result.earlyGoingMinutes, 0);
    assert.equal(result.status, 'PRESENT');
  });
});

describe('historical and other days are graded exactly as before', () => {
  test('biometric IN/OUT/IN/OUT stays first in / last out', () => {
    const swipes = [door(TUESDAY, '09:00', 'IN'), door(TUESDAY, '11:00', 'OUT'), door(TUESDAY, '11:30', 'IN'), door(TUESDAY, '18:00', 'OUT')];
    assert.equal(faceSessions(swipes), null);
    assert.equal(day(swipes).workedMinutes, 540);
  });

  test('a day mixing face and biometric punches stays first in / last out', () => {
    const mixed = [door(TUESDAY, '09:00', 'IN'), face(TUESDAY, '11:00', 'OUT'), face(TUESDAY, '11:30', 'IN'), face(TUESDAY, '18:00', 'OUT')];
    assert.equal(faceSessions(mixed), null);
    assert.equal(day(mixed).workedMinutes, 540);
  });

  test('an older face day (IN, OUT, OUT, OUT) grades exactly as before, and allows Check In again', () => {
    const older = [face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '13:00', 'OUT'), face(TUESDAY, '15:00', 'OUT'), face(TUESDAY, '18:00', 'OUT')];
    const asBefore = day([door(TUESDAY, '09:00', 'IN'), door(TUESDAY, '18:00', 'OUT')]);
    const result = day(older);
    for (const key of ['workedMinutes', 'breakMinutes', 'status', 'lateMinutes', 'earlyGoingMinutes', 'overtimeMinutes']) {
      assert.equal(result[key], asBefore[key], key);
    }
    assert.equal(String(result.checkOutAt), String(at(TUESDAY, '18:00')), 'the last of the run of OUTs');
    assert.deepEqual(faceSessions(older).sessions.map((s) => s.minutes), [540]);
    assert.equal(punchTypeRefusal(older, 'IN'), null, 'latest punch is a Check Out: Check In again');
    assert.equal(punchTypeRefusal(older, 'OUT'), 'ALREADY_CHECKED_OUT');

    // The production case: IN 14:10, OUT 14:13, 14:19, 14:50 -- 40 minutes, then a new session.
    const today = [face(TUESDAY, '14:10', 'IN'), face(TUESDAY, '14:13', 'OUT'), face(TUESDAY, '14:19', 'OUT'), face(TUESDAY, '14:50', 'OUT')];
    assert.equal(day(today).workedMinutes, 40);
    assert.equal(punchTypeRefusal(today, 'IN'), null);
    const again = [...today, face(TUESDAY, '15:30', 'IN')];
    assert.equal(punchTypeRefusal(again, 'IN'), 'ALREADY_CHECKED_IN');
    assert.equal(punchTypeRefusal(again, 'OUT'), null, 'Check Out after the new Check In');
    const closed = [...again, face(TUESDAY, '16:30', 'OUT')];
    assert.equal(day(closed).workedMinutes, 40 + 60, 'both sessions; the 14:50-15:30 break is not work');
    assert.equal(day(closed).breakMinutes, 40);
    assert.equal(punchTypeRefusal(closed, 'IN'), null);
    assert.equal(punchTypeRefusal(closed, 'OUT'), 'ALREADY_CHECKED_OUT');
  });

  test('two face Check Ins in a row are not read as sessions (cannot be recorded; graded as before)', () => {
    const doubled = [face(TUESDAY, '09:00', 'IN'), face(TUESDAY, '09:30', 'IN'), face(TUESDAY, '18:00', 'OUT')];
    assert.equal(faceSessions(doubled), null);
    assert.equal(day(doubled).workedMinutes, 540);
  });

  test('face punches starting with OUT are not sessions', () => {
    assert.equal(faceSessions([face(TUESDAY, '09:00', 'OUT'), face(TUESDAY, '18:00', 'IN')]), null);
  });

  test('9. the monthly roll-up payroll reads is unchanged in shape and counts sessions as worked', () => {
    const month = summarizeMonth([day(THREE_SESSIONS), day([door(TUESDAY, '09:00', 'IN'), door(TUESDAY, '18:00', 'OUT')])]);
    assert.equal(month.present, 2);
    assert.equal(month.payableDays, 2);
    assert.equal(month.totalWorkedMinutes, 480 + 540);
  });
});

describe('Check In / Check Out sequence', () => {
  test('4-6. no two IN or two OUT in a row; OUT needs an open session; IN again after OUT', () => {
    assert.equal(punchTypeRefusal([], 'IN'), null);
    assert.equal(punchTypeRefusal([], 'OUT'), 'NOT_CHECKED_IN');
    const open = THREE_SESSIONS.slice(0, 1);
    assert.equal(punchTypeRefusal(open, 'IN'), 'ALREADY_CHECKED_IN');
    assert.equal(punchTypeRefusal(open, 'OUT'), null);
    const closed = THREE_SESSIONS.slice(0, 2);
    assert.equal(punchTypeRefusal(closed, 'OUT'), 'ALREADY_CHECKED_OUT');
    assert.equal(punchTypeRefusal(closed, 'IN'), null, 'a new session after a Check Out');
    assert.equal(punchTypeRefusal(THREE_SESSIONS.slice(0, 5), 'IN'), 'ALREADY_CHECKED_IN');
    assert.equal(punchTypeRefusal(THREE_SESSIONS, 'IN'), null);
  });

  test('order is by time, not by the order stored', () => {
    const shuffled = [THREE_SESSIONS[2], THREE_SESSIONS[0], THREE_SESSIONS[1]];
    assert.equal(punchTypeRefusal(shuffled, 'IN'), 'ALREADY_CHECKED_IN');
    assert.equal(day(shuffled).status, 'MISSING_PUNCH');
  });

  test('status: Not Started, Checked In, Checked Out, with sessions and breaks', () => {
    assert.equal(punchDaySummary(null).state, 'NOT_STARTED');
    const evaluated = (punches) => ({ punches, ...day(punches) });
    const open = punchDaySummary(evaluated(THREE_SESSIONS.slice(0, 3)));
    assert.equal(open.state, 'CHECKED_IN');
    assert.equal(String(open.openSince), String(at(TUESDAY, '11:30')));
    assert.equal(open.completedSessions, 1);
    assert.equal(open.breakMinutes, 30);
    const done = punchDaySummary(evaluated(THREE_SESSIONS));
    assert.equal(done.state, 'CHECKED_OUT');
    assert.equal(done.workedMinutes, 480);
    assert.equal(done.openSince, null);
    assert.deepEqual(done.refusals, { IN: null, OUT: 'ALREADY_CHECKED_OUT' });
  });
});
