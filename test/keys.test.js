import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyParser } from '../src/keys.js';

function harness() {
  let pending = null;
  const p = new KeyParser({
    escTimeoutMs: 30,
    setTimer: (fn) => { pending = fn; return 1; },
    clearTimer: () => { pending = null; },
  });
  const events = [];
  p.on('esc', () => events.push('esc'));
  p.on('ctrlc', () => events.push('ctrlc'));
  p.on('char', (c) => events.push(['char', c]));
  const feed = (s) => p.feed(Buffer.from(s, 'latin1'));
  const flush = () => { const f = pending; pending = null; f?.(); };
  return { feed, flush, events };
}

test('lone ESC emits esc after timeout', () => {
  const h = harness();
  h.feed('\x1b');
  assert.deepEqual(h.events, []);
  h.flush();
  assert.deepEqual(h.events, ['esc']);
});

test('arrow key is ignored', () => {
  const h = harness();
  h.feed('\x1b[A');
  h.flush();
  assert.deepEqual(h.events, []);
});

test('SS3 arrow key is ignored', () => {
  const h = harness();
  h.feed('\x1bOB');
  h.flush();
  assert.deepEqual(h.events, []);
});

test('arrow split across chunks is ignored', () => {
  const h = harness();
  h.feed('\x1b');
  h.feed('[A');
  h.flush();
  assert.deepEqual(h.events, []);
});

test('ESC then letter in one chunk is an Alt combo and ignored', () => {
  const h = harness();
  h.feed('\x1bq');
  h.flush();
  assert.deepEqual(h.events, []);
});

test('double ESC', () => {
  const h = harness();
  h.feed('\x1b\x1b');
  h.flush();
  assert.deepEqual(h.events, ['esc', 'esc']);
});

test('ctrl-c', () => {
  const h = harness();
  h.feed('\x03');
  assert.deepEqual(h.events, ['ctrlc']);
});

test('y and n', () => {
  const h = harness();
  h.feed('yn');
  assert.deepEqual(h.events, [['char', 'y'], ['char', 'n']]);
});

test('paste with ESC sequences then real ESC', () => {
  const h = harness();
  h.feed('abc\x1b[1;5C');
  h.flush();
  h.feed('\x1b');
  h.flush();
  assert.deepEqual(h.events, [['char', 'a'], ['char', 'b'], ['char', 'c'], 'esc']);
});

test('ctrl-c inside a half-read sequence still counts', () => {
  const h = harness();
  h.feed('\x1b[\x03');
  assert.deepEqual(h.events, ['ctrlc']);
});
