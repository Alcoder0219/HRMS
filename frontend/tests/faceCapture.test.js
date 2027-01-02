import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FACE_CONSENT_VERSION,
  FRAME_GAP_MS,
  SETTLE_MS,
  STEP_PROMPTS,
  cameraErrorMessage,
  captureDurationMs,
  captureSchedule,
  failureLabel,
  faceErrorMessage,
  locationErrorMessage,
  percent,
  stripDataUrl,
} from '../src/utils/faceCapture.js';

/** Client-side helpers for face attendance: capture timing and the messages people see. */

test('the capture schedule follows the challenge steps, with time to read each prompt', () => {
  const steps = ['CENTER', 'LEFT', 'RIGHT', 'CENTER'];
  const schedule = captureSchedule(steps, { CENTER: 2, LEFT: 3, RIGHT: 3 });

  assert.equal(schedule.length, 10);
  assert.deepEqual([...new Set(schedule.map((shot) => shot.stepIndex))], [0, 1, 2, 3]);
  assert.equal(schedule[0].atMs, SETTLE_MS, 'the first frame waits for the first prompt');
  assert.equal(schedule[1].atMs - schedule[0].atMs, FRAME_GAP_MS);
  // A new step always waits a full settle period after the last frame of the one before.
  assert.equal(schedule[2].atMs - schedule[1].atMs, FRAME_GAP_MS + SETTLE_MS);
  schedule.slice(1).forEach((shot, i) => assert.ok(shot.atMs > schedule[i].atMs, 'strictly increasing'));
  assert.ok(captureDurationMs(steps, { CENTER: 2, LEFT: 3, RIGHT: 3 }) < 10_000, 'the whole capture is quick');
});

test('every step has a prompt, and the consent version matches the server', () => {
  ['CENTER', 'LEFT', 'RIGHT'].forEach((step) => assert.ok(STEP_PROMPTS[step]));
  assert.match(STEP_PROMPTS.LEFT, /LEFT/);
  assert.equal(FACE_CONSENT_VERSION, 'face-consent-v1');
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
