import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FACE_CONSENT_VERSION,
  FRAME_GAP_MS,
  OPENING_SETTLE_MS,
  RETURN_PROMPT,
  RETURN_SETTLE_MS,
  STEP_PROMPTS,
  TURN_FRAME_GAP_MS,
  TURN_SETTLE_MS,
  cameraErrorMessage,
  captureDurationMs,
  captureSchedule,
  failureLabel,
  faceErrorMessage,
  locationErrorMessage,
  locationPermission,
  PUNCH_ACTION_LABELS,
  PUNCH_TYPE_REFUSALS,
  punchTypeMessage,
  percent,
  stepPrompt,
  stripDataUrl,
} from '../src/utils/faceCapture.js';

/** Client-side helpers for face attendance: capture timing and the messages people see. */

const PER_STEP = { CENTER: 2, LEFT: 3, RIGHT: 3 };

test('the capture schedule follows the challenge: look, one turn, look back', () => {
  const steps = ['CENTER', 'RIGHT', 'CENTER'];
  const schedule = captureSchedule(steps, PER_STEP);

  assert.equal(schedule.length, 7);
  assert.deepEqual([...new Set(schedule.map((shot) => shot.stepIndex))], [0, 1, 2]);
  assert.equal(schedule[0].promptAtMs, 0);
  assert.equal(schedule[0].atMs, OPENING_SETTLE_MS, 'the first frame waits for the first prompt');
  assert.equal(schedule[1].atMs - schedule[0].atMs, FRAME_GAP_MS);
  // The turn prompt appears as the last opening frame is taken, and gets time to be read and followed.
  assert.equal(schedule[2].promptAtMs, schedule[1].atMs);
  assert.equal(schedule[2].atMs - schedule[2].promptAtMs, TURN_SETTLE_MS);
  assert.equal(schedule[3].atMs - schedule[2].atMs, TURN_FRAME_GAP_MS, 'turn frames are spread to catch the widest point');
  assert.equal(schedule[5].promptAtMs, schedule[4].atMs);
  assert.equal(schedule[5].atMs - schedule[5].promptAtMs, RETURN_SETTLE_MS);
  schedule.slice(1).forEach((shot, i) => assert.ok(shot.atMs > schedule[i].atMs, 'strictly increasing'));
  schedule.forEach((shot) => assert.ok(shot.promptAtMs < shot.atMs, 'no frame before its prompt'));
  assert.ok(captureDurationMs(steps, PER_STEP) <= 5_000, 'the whole capture takes about five seconds');
});

test('every step has a prompt; looking back is asked for in words; the consent version matches', () => {
  ['CENTER', 'LEFT', 'RIGHT'].forEach((step) => assert.ok(STEP_PROMPTS[step]));
  assert.match(STEP_PROMPTS.LEFT, /LEFT/);
  assert.match(STEP_PROMPTS.RIGHT, /RIGHT/);
  assert.equal(stepPrompt('CENTER', 0), STEP_PROMPTS.CENTER);
  assert.equal(stepPrompt('LEFT', 1), STEP_PROMPTS.LEFT);
  assert.equal(stepPrompt('CENTER', 2), RETURN_PROMPT);
  assert.equal(stepPrompt(null), 'Hold still');
  assert.equal(FACE_CONSENT_VERSION, 'face-consent-v1');
});

test('location permission is reported when the browser can say, and null when it cannot', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setNavigator = (value) => Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
  try {
    setNavigator({ permissions: { query: async ({ name }) => ({ state: name === 'geolocation' ? 'granted' : 'prompt' }) } });
    assert.equal(await locationPermission(), 'granted');
    setNavigator({ permissions: { query: async () => ({ state: 'denied' }) } });
    assert.equal(await locationPermission(), 'denied');
    setNavigator({ permissions: { query: async () => { throw new TypeError('unsupported'); } } });
    assert.equal(await locationPermission(), null);
    setNavigator({});
    assert.equal(await locationPermission(), null);
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  }
});

test('Check In / Check Out: the chosen action is checked against today before the camera starts', () => {
  const none = { checkedIn: false, checkedOut: false };
  const inOnly = { checkedIn: true, checkedOut: false };
  const both = { checkedIn: true, checkedOut: true };

  assert.equal(punchTypeMessage(none, 'IN'), null);
  assert.equal(punchTypeMessage(inOnly, 'IN'), 'You have already checked in.');
  assert.equal(punchTypeMessage(none, 'OUT'), 'Please check in first.');
  assert.equal(punchTypeMessage(inOnly, 'OUT'), null);
  assert.equal(punchTypeMessage(both, 'OUT'), 'You have already checked out.');
  assert.equal(punchTypeMessage(both, 'IN'), 'You have already checked in.');
  // No status yet: the server decides.
  assert.equal(punchTypeMessage(null, 'OUT'), null);

  assert.deepEqual(PUNCH_ACTION_LABELS, { IN: 'Check In', OUT: 'Check Out' });
  PUNCH_TYPE_REFUSALS.forEach((code) => assert.notEqual(failureLabel(code), code, `labelled: ${code}`));
});

test('data URLs are reduced to their base64 payload', () => {
  assert.equal(stripDataUrl('data:image/jpeg;base64,QUJD'), 'QUJD');
  assert.equal(stripDataUrl('QUJD'), 'QUJD');
});

test('camera and location problems get specific, actionable messages', () => {
  assert.match(cameraErrorMessage({ name: 'NotAllowedError' }), /denied/);
  assert.match(cameraErrorMessage({ name: 'NotFoundError' }), /No camera/);
  assert.match(cameraErrorMessage({ name: 'NotReadableError' }), /another app/);
  assert.match(locationErrorMessage({ code: 1 }), /denied/);
  assert.match(locationErrorMessage({ code: 2 }), /GPS/);
  assert.match(locationErrorMessage({ code: 3 }), /too long/);
});

test('API failures read as sentences; the server\'s own message wins', () => {
  assert.match(faceErrorMessage({ status: 0 }), /internet/);
  assert.match(faceErrorMessage({ status: 429 }), /Too many/);
  assert.equal(faceErrorMessage({ status: 422, message: 'You are 350 m from Camel Oil.' }), 'You are 350 m from Camel Oil.');
  // The server masks 5xx text as "Internal server error"; an unavailable engine is named instead.
  assert.match(faceErrorMessage({ status: 503, code: 'FACE_UNAVAILABLE', message: 'Internal server error' }), /not available/);
  assert.equal(failureLabel('OUTSIDE_RADIUS'), 'Outside unit radius');
  assert.equal(failureLabel('SOMETHING_NEW'), 'SOMETHING_NEW');
  assert.equal(percent(0.934), '93%');
  assert.equal(percent(null), '—');
});
