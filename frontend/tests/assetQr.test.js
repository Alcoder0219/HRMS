import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_QR_STICKERS, toggleOne, pageState, togglePage, stickerErrorMessage, showPdf } from '../src/utils/assetQr.js';

test('ticking and unticking one asset leaves the rest alone', () => {
  const start = new Set(['a']);
  const ticked = toggleOne(start, 'b');
  assert.deepEqual([...ticked].sort(), ['a', 'b']);
  assert.deepEqual([...start], ['a'], 'a new Set, not the old one changed');
  assert.deepEqual([...toggleOne(ticked, 'a')], ['b']);
});

test('the header box: none, some or all of this page ticked', () => {
  assert.deepEqual(pageState(new Set(), ['a', 'b']), { all: false, some: false });
  assert.deepEqual(pageState(new Set(['a']), ['a', 'b']), { all: false, some: true });
  assert.deepEqual(pageState(new Set(['a', 'b', 'z']), ['a', 'b']), { all: true, some: false });
  assert.deepEqual(pageState(new Set(['z']), []), { all: false, some: false }, 'an empty page is never "all"');
});

test('the header box ticks the whole page, then unticks it -- ticks on other pages stay', () => {
  const other = new Set(['x']);
  const all = togglePage(other, ['a', 'b']);
  assert.deepEqual([...all].sort(), ['a', 'b', 'x']);
  assert.deepEqual([...togglePage(all, ['a', 'b'])], ['x']);
  assert.deepEqual([...togglePage(new Set(['a']), ['a', 'b'])].sort(), ['a', 'b'], 'part-ticked: ticks the rest');
});

test('a failed print says why, by status', () => {
  assert.match(stickerErrorMessage({ status: 404 }), /no longer in the register/);
  assert.match(stickerErrorMessage({ status: 400 }), new RegExp(MAX_QR_STICKERS.toLocaleString('en')));
  assert.match(stickerErrorMessage({ status: 403 }), /permission/);
  assert.equal(stickerErrorMessage({ status: 0, message: 'Network error - unable to reach the server' }), 'Network error - unable to reach the server');
  assert.equal(stickerErrorMessage({ status: 500, message: 'Request failed' }), 'The QR stickers could not be generated');
});

test('with no tab to show it in, the PDF is downloaded instead', () => {
  const downloads = [];
  const blob = { size: 10 };
  showPdf(null, blob, 'qr-stickers-3.pdf', (...args) => downloads.push(args));
  showPdf({ closed: true }, blob, 'qr-sticker-AST00001.pdf', (...args) => downloads.push(args));
  assert.deepEqual(downloads.map(([, name]) => name), ['qr-stickers-3.pdf', 'qr-sticker-AST00001.pdf']);
});
