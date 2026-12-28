/** A real finger on the phone for live mode (live-finger.ts), with a pretend phone shell in place of adb. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerCommand, PhoneFinger } from '../live-finger.js';

/** Writes down each command it gets and says it worked; one that holds fatal ends the line without a word. */
const SHELL = "const fs = require('fs'); let rest = ''; process.stdin.on('data', (d) => { rest += d; for (let at = rest.indexOf('\\n'); at >= 0; at = rest.indexOf('\\n')) {"
  + " const line = rest.slice(0, at); rest = rest.slice(at + 1); const n = /ok-(\\d+)/.exec(line)[1]; fs.appendFileSync(process.argv[1], line.split(' && ')[0] + '\\n');"
  + " if (process.argv[2] && line.includes(process.argv[2])) process.exit(0); console.log('ok-' + n); } });";

async function withPhone(fatal: string, use: (finger: PhoneFinger, got: () => string[], finds: () => number) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'finger-'));
  const file = join(dir, 'got.txt');
  let finds = 0;
  const finger = new PhoneFinger(async () => { finds++; return { command: process.execPath, args: ['-e', SHELL, file, ...(fatal ? [fatal] : [])] }; });
  try {
    await use(finger, () => readFileSync(file, 'utf8').trim().split('\n').filter((line) => line !== 'true'), () => finds);
  } finally {
    finger.end();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe('a real finger on the phone', () => {
  it('knows its few moves and nothing else', () => {
    assert.equal(fingerCommand({ kind: 'tap', x1: 540, y1: 1260 }), 'input tap 540 1260');
    assert.equal(fingerCommand({ kind: 'hold', x1: 5, y1: 6, x2: 5, y2: 6, ms: 800 }), 'input swipe 5 6 5 6 800');
    assert.equal(fingerCommand({ kind: 'drag', x1: 5, y1: 6, x2: 7, y2: 8, ms: 1500 }), 'input draganddrop 5 6 7 8 1500');
    assert.equal(fingerCommand({ kind: 'enter' }), 'input keyevent 66');
    assert.equal(fingerCommand({ kind: 'double', x1: 540, y1: 1260 }), 'input tap 540 1260 & sleep 0.1; input tap 540 1260; wait');
    assert.equal(fingerCommand({ kind: 'double', x1: 540 }), undefined);
    assert.equal(fingerCommand({ kind: 'double', x1: '5; reboot' as unknown as number, y1: 2 }), undefined);
    assert.equal(fingerCommand({ kind: 'type', text: "Asha's cake; rm -rf" }), "input text 'Asha'\\''s%scake;%srm%s-rf'", 'quoted for the phone');
    const bad: unknown[] = [{ kind: 'tap' }, { kind: 'tap', x1: 1.5, y1: 2 }, { kind: 'tap', x1: '5; reboot', y1: 2 }, { kind: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4, ms: 90_000 },
      { kind: 'type', text: 'two\nlines' }, { kind: 'type', text: '\u0928' }, { kind: 'type', text: '100%sure' }, { kind: 'reboot', x1: 1, y1: 2, x2: 3, y2: 4, ms: 300 }, { kind: 'toString', x1: 1, y1: 2, x2: 3, y2: 4, ms: 300 }, {}];
    for (const one of bad) assert.equal(fingerCommand(one as Parameters<typeof fingerCommand>[0]), undefined, JSON.stringify(one));
  });

  it('starts the two taps of a double tap together and answers once, in a real shell', { skip: process.platform === 'win32' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'finger-sh-'));
    const sent = join(dir, 'sent.txt');
    const order = join(dir, 'order.txt');
    // Keeps the whole line as the real run() wrote it, and answers it.
    const keeper = "const fs = require('fs'); process.stdin.on('data', (d) => { for (const line of String(d).split('\\n').filter(Boolean)) {"
      + " fs.appendFileSync(process.argv[1], line + '\\n'); console.log('ok-' + /ok-(\\d+)/.exec(line)[1]); } });";
    const finger = new PhoneFinger(async () => ({ command: process.execPath, args: ['-e', keeper, sent] }));
    try {
      assert.equal(await finger.make({ kind: 'double', x1: 7, y1: 8 }), 'done');
      const line = readFileSync(sent, 'utf8').trim().split('\n')[1];
      const n = /ok-(\d+)/.exec(line)![1];
      // A slow "input", as on the phone: it takes longer to start than the gap between the taps.
      writeFileSync(join(dir, 'input'), '#!/bin/sh\necho start >> "$ORDER"\nsleep 0.6\necho end >> "$ORDER"\nexit "$FAIL"\n');
      chmodSync(join(dir, 'input'), 0o755);
      for (const fail of ['0', '1']) {
        writeFileSync(order, '');
        const said = execFileSync('/bin/sh', { input: line + '\n', encoding: 'utf8', env: { PATH: dir + ':/bin:/usr/bin', ORDER: order, FAIL: fail } });
        assert.match(said, new RegExp('^(ok|no)-' + n + '\n$'), 'one answer');
        assert.deepEqual(readFileSync(order, 'utf8').trim().split('\n'), ['start', 'start', 'end', 'end']);
      }
    } finally {
      finger.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes a whole stroke as one command that always lifts the finger', async () => withPhone('', async (finger, got) => {
    assert.equal(await finger.make({ kind: 'stroke', points: [[1, 2], [3, 4]] }), 'done');
    assert.equal(await finger.make({ kind: 'stroke', points: [[1, 2]] }), 'no-link');
    assert.deepEqual(got(), ['input motionevent DOWN 1 2; input motionevent MOVE 3 4; input motionevent UP 3 4']);
  }));

  it('waits longer for a long stroke than for a tap', async () => {
    // Answers a command 4.6 s after it came: later than a plain touch is waited for.
    const slow = "let rest = ''; process.stdin.on('data', (d) => { rest += d; for (let at = rest.indexOf('\\n'); at >= 0; at = rest.indexOf('\\n')) {"
      + " const line = rest.slice(0, at); rest = rest.slice(at + 1); const n = /ok-(\\d+)/.exec(line)[1]; setTimeout(() => console.log('ok-' + n), line.startsWith('true') ? 0 : 4600); } });";
    const finger = new PhoneFinger(async () => ({ command: process.execPath, args: ['-e', slow] }));
    try {
      assert.equal(await finger.make({ kind: 'stroke', points: Array.from({ length: 10 }, (_, i): [number, number] => [i, i]) }), 'done');
    } finally {
      finger.end();
    }
  });

  it('opens its line once and makes each touch over it', async () => withPhone('', async (finger, got, finds) => {
    assert.equal(await finger.start(), true);
    assert.deepEqual(await Promise.all([finger.make({ kind: 'tap', x1: 1, y1: 2 }), finger.make({ kind: 'tap', x1: 3, y1: 4 })]), ['done', 'done']);
    assert.equal(await finger.make({ kind: 'nonsense' }), 'no-link');
    assert.deepEqual([got(), finds()], [['input tap 1 2', 'input tap 3 4'], 1]);
  }));

  it('never makes a touch twice when no word came back, and opens a new line for the next', async () => withPhone('tap 9 9', async (finger, got, finds) => {
    assert.equal(await finger.make({ kind: 'tap', x1: 9, y1: 9 }), 'unsure');
    assert.equal(await finger.make({ kind: 'tap', x1: 1, y1: 2 }), 'done');
    assert.deepEqual([got(), finds()], [['input tap 9 9', 'input tap 1 2'], 2]);
  }));

  it('says so at once when there is no phone, and does not look for it at every press', async () => {
    let finds = 0;
    const finger = new PhoneFinger(async () => { finds++; return undefined; });
    assert.deepEqual([await finger.make({ kind: 'tap', x1: 1, y1: 2 }), await finger.make({ kind: 'tap', x1: 1, y1: 2 }), finds], ['no-link', 'no-link', 1]);
    finger.end();
  });
});
