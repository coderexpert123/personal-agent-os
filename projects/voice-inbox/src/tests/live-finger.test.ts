/** A real finger on the phone for live mode (live-finger.ts), with a pretend phone shell in place of adb. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerCommand, PhoneFinger, PhoneLock, unlockCommand, type UnlockMade } from '../live-finger.js';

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

/** As SHELL, but keeps each line whole, and in the mode 'die' ends on the PIN without a word. */
const LOCK_SHELL = "const fs = require('fs'); let rest = ''; process.stdin.on('data', (d) => { rest += d; for (let at = rest.indexOf('\\n'); at >= 0; at = rest.indexOf('\\n')) {"
  + " const line = rest.slice(0, at); rest = rest.slice(at + 1); const n = /ok-(\\d+)/.exec(line)[1]; fs.appendFileSync(process.argv[1], line + '\\n');"
  + " const pin = line.includes('input text'); if (pin && process.argv[2] === 'die') process.exit(0);"
  + " console.log('ok-' + n); } });";

const WINDOW = 'case "$(cat "$STATE")" in none) ;; false) echo "    isKeyguardShowing=false";; *) echo "    isKeyguardShowing=true";; esac';

/** A phone whose lock is a file, with stand-ins for its programs on PATH: the environment for a real shell, and what was asked of them. */
function lockedPhone(o: { state: string; wm?: string; input?: string; dumpsys?: string }): { env: Record<string, string>; log: () => string[]; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'finger-lock-'));
  const state = join(dir, 'state');
  const log = join(dir, 'log');
  const stand = (name: string, body: string): void => {
    writeFileSync(join(dir, name), '#!/bin/sh\n' + body + '\n');
    chmodSync(join(dir, name), 0o755);
  };
  writeFileSync(state, o.state);
  writeFileSync(log, '');
  stand('sleep', ':');
  // Asked about the PIN screen, it names it as showing from the third time on.
  stand('dumpsys', o.dumpsys ?? 'if [ "$1" = activity ]; then echo . >> "$STATE.asks"; if [ "$(grep -c . "$STATE.asks")" -gt 2 ]; then echo "  isBouncerShowing(): true"; else echo "  isBouncerShowing(): false"; fi; exit; fi\n' + WINDOW);
  stand('input', 'echo "$*" >> "$LOG"\n' + (o.input ?? 'case "$*" in "text 1234") echo typed > "$STATE";; "keyevent 66") if [ "$(cat "$STATE")" = typed ]; then echo false > "$STATE"; fi;; esac'));
  stand('wm', 'echo "wm $*" >> "$LOG"\n' + (o.wm ?? ''));
  return {
    env: { PATH: dir + ':/bin:/usr/bin', STATE: state, LOG: log },
    log: () => readFileSync(log, 'utf8').split('\n').filter((line) => line !== ''),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** What the real command does in a real shell. */
function onLockedPhone(o: Parameters<typeof lockedPhone>[0] & { pin?: string }): { said: string; log: string[] } {
  const phone = lockedPhone(o);
  try {
    const said = execFileSync('/bin/sh', { input: unlockCommand(o.pin ?? '1234')! + ' && echo ok || echo no\n', encoding: 'utf8', env: phone.env });
    return { said: said.trim(), log: phone.log() };
  } finally {
    phone.done();
  }
}

/** PhoneFinger over a real /bin/sh as its line, so what it hears back is the shell's own. */
async function overRealShell(o: Parameters<typeof lockedPhone>[0], pin: string): Promise<{ made: UnlockMade; typed: string[] }> {
  const phone = lockedPhone(o);
  const env = Object.entries(phone.env).map(([name, value]) => name + '=' + value);
  const finger = new PhoneFinger(async () => ({ command: '/usr/bin/env', args: [...env, '/bin/sh'] }));
  try {
    const made = await finger.unlock(pin);
    return { made, typed: phone.log().filter((line) => line.startsWith('text') || line === 'keyevent 66') };
  } finally {
    finger.end();
    phone.done();
  }
}

async function withLock(mode: string, use: (finger: PhoneFinger, sent: () => string[]) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'finger-unlock-'));
  const file = join(dir, 'got.txt');
  writeFileSync(file, '');
  const finger = new PhoneFinger(async () => ({ command: process.execPath, args: ['-e', LOCK_SHELL, file, mode] }));
  try {
    await use(finger, () => readFileSync(file, 'utf8').split('\n').filter((line) => line.includes('input text')));
  } finally {
    finger.end();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe("the phone's own lock", () => {
  const skip = { skip: process.platform === 'win32' };

  it('makes a command for a PIN and for nothing else', () => {
    assert.equal(typeof unlockCommand('1234'), 'string');
    for (const bad of ['', '123', '12a4', '1234; reboot', "1234'"]) assert.equal(unlockCommand(bad), undefined, JSON.stringify(bad));
  });

  it('wakes a locked phone, types the PIN and Enter, and says ok', skip, () => {
    assert.deepEqual(onLockedPhone({ state: 'true' }), { said: 'ok', log: ['keyevent KEYCODE_WAKEUP', 'wm dismiss-keyguard', 'text 1234', 'keyevent 66'] });
  });

  it('types nothing before the PIN screen is named as showing', skip, () => {
    const dumpsys = 'if [ "$1" = activity ]; then echo . >> "$STATE.asks"; if [ "$(grep -c . "$STATE.asks")" -gt 2 ]; then echo "pad shown" >> "$LOG"; echo "  isBouncerShowing(): true"; else echo "  isBouncerShowing(): false"; fi; exit; fi\n' + WINDOW;
    assert.deepEqual(onLockedPhone({ state: 'true', dumpsys }), { said: 'ok', log: ['keyevent KEYCODE_WAKEUP', 'wm dismiss-keyguard', 'pad shown', 'text 1234', 'keyevent 66'] });
  });

  it('types nothing while the PIN screen is named as not showing', skip, async () => {
    const dumpsys = 'if [ "$1" = activity ]; then echo "  isBouncerShowing(): false"; exit; fi\n' + WINDOW;
    const got = onLockedPhone({ state: 'true', dumpsys });
    assert.equal(got.said, 'no');
    assert.deepEqual(got.log.filter((line) => /text|66/.test(line)), []);
    assert.deepEqual(await overRealShell({ state: 'true', dumpsys }, '1234'), { made: 'no-pad', typed: [] });
  });

  it('still types the PIN once on a phone that does not say whether its PIN screen shows', skip, () => {
    const got = onLockedPhone({ state: 'true', dumpsys: 'if [ "$1" = activity ]; then exit; fi\n' + WINDOW });
    assert.equal(got.said, 'ok');
    assert.deepEqual(got.log.filter((line) => line.startsWith('text')), ['text 1234']);
  });

  it('touches nothing on a phone that is already unlocked', skip, () => {
    assert.deepEqual(onLockedPhone({ state: 'false' }), { said: 'ok', log: [] });
  });

  it('types nothing when a finger on the sensor was first', skip, () => {
    const got = onLockedPhone({ state: 'true', wm: 'echo false > "$STATE"' });
    assert.equal(got.said, 'ok');
    assert.deepEqual(got.log.filter((line) => /text|66/.test(line)), []);
  });

  it('presses no Enter on a phone that opens as soon as the PIN is in', skip, () => {
    const got = onLockedPhone({ state: 'true', input: 'case "$*" in "text 1234") echo false > "$STATE";; esac' });
    assert.equal(got.said, 'ok');
    assert.equal(got.log.includes('keyevent 66'), false);
  });

  it('says no to a wrong PIN and types it once', skip, () => {
    const got = onLockedPhone({ state: 'true', pin: '9999' });
    assert.equal(got.said, 'no');
    assert.equal(got.log.filter((line) => line.startsWith('text')).length, 1);
  });

  it('says no and types nothing when the phone tells nothing about its lock', skip, () => {
    const got = onLockedPhone({ state: 'none' });
    assert.equal(got.said, 'no');
    assert.deepEqual(got.log.filter((line) => /text|66/.test(line)), []);
  });

  it('counts as locked while any screen the phone names is locked', skip, () => {
    const both = 'echo "    isKeyguardShowing=false"; echo "    isKeyguardShowing=true"';
    const got = onLockedPhone({ state: 'true', dumpsys: both });
    assert.equal(got.said, 'no');
    assert.deepEqual(got.log.filter((line) => line.startsWith('text')), ['text 1234']);
  });

  it('is done when the phone says so', async () => withLock('ok', async (finger, sent) => {
    assert.equal(await finger.unlock('1234'), 'done');
    assert.equal(sent().length, 1);
  }));

  it('is done, refused or without a lock screen, as the shell itself says', skip, async () => {
    assert.deepEqual(await overRealShell({ state: 'true' }, '1234'), { made: 'done', typed: ['text 1234', 'keyevent 66'] });
    assert.deepEqual(await overRealShell({ state: 'true' }, '9999'), { made: 'refused', typed: ['text 9999', 'keyevent 66'] });
    assert.deepEqual(await overRealShell({ state: 'none' }, '1234'), { made: 'no-pad', typed: [] });
  });

  it('is unsure when no word comes back, the PIN sent once', async () => withLock('die', async (finger, sent) => {
    assert.equal(await finger.unlock('1234'), 'unsure');
    assert.equal(sent().length, 1);
  }));

  it('says so when there is no way to the phone', async () => {
    const finger = new PhoneFinger(async () => undefined);
    assert.equal(await finger.unlock('1234'), 'no-link');
    finger.end();
  });

  it('sends nothing for what is no PIN', async () => withLock('ok', async (finger, sent) => {
    assert.equal(await finger.unlock('12'), 'no-pin');
    assert.equal(await finger.start(), true);
    assert.equal(sent().length, 0);
  }));
});

/** PhoneLock on a made-up clock, with a type() that counts and answers what the test says next. */
function lockOf(o: { name?: string; read?: (name: string) => Promise<string | undefined> } = {}) {
  const t = { now: 1_000_000, pin: '1234', next: 'refused' as UnlockMade, typed: [] as string[], lock: undefined as unknown as PhoneLock };
  t.lock = new PhoneLock({
    name: () => ('name' in o ? o.name : 'dummy-name'),
    read: o.read ?? (async () => t.pin),
    type: async (pin) => { t.typed.push(pin); return t.next; },
    now: () => t.now,
  });
  return t;
}
const orders = async (t: ReturnType<typeof lockOf>, ...made: UnlockMade[]): Promise<UnlockMade[]> => {
  const got: UnlockMade[] = [];
  for (const next of made) { t.next = next; got.push(await t.lock.unlock()); }
  return got;
};

describe('PhoneLock', () => {
  it('does not type a third time after two refusals', async () => {
    const t = lockOf();
    assert.deepEqual(await orders(t, 'refused', 'refused', 'refused'), ['refused', 'refused', 'held']);
    assert.equal(t.typed.length, 2);
  });

  it('types again after 30 minutes, not a moment before', async () => {
    const t = lockOf();
    await orders(t, 'refused', 'refused');
    t.now += 30 * 60_000 - 1;
    assert.deepEqual(await orders(t, 'done'), ['held']);
    t.now += 1;
    assert.deepEqual(await orders(t, 'done'), ['done']);
    assert.equal(t.typed.length, 3);
  });

  it('neither counts nor clears for a phone out of reach', async () => {
    const t = lockOf();
    assert.deepEqual(await orders(t, 'refused', 'no-link', 'refused', 'refused'), ['refused', 'no-link', 'refused', 'held']);
    assert.equal(t.typed.length, 3);
  });

  it('counts a try that may have been typed', async () => {
    const t = lockOf();
    assert.deepEqual(await orders(t, 'unsure', 'unsure', 'unsure'), ['unsure', 'unsure', 'held']);
  });

  it('never holds for a phone that shows no lock screen', async () => {
    const t = lockOf();
    assert.deepEqual(await orders(t, 'no-pad', 'no-pad', 'no-pad'), ['no-pad', 'no-pad', 'no-pad']);
    assert.equal(t.typed.length, 3);
  });

  it('types once for two orders at once, and counts it once', async () => {
    const t = lockOf();
    assert.deepEqual(await Promise.all([t.lock.unlock(), t.lock.unlock()]), ['refused', 'refused']);
    assert.equal(t.typed.length, 1);
    assert.deepEqual(await orders(t, 'refused', 'refused'), ['refused', 'held']);
    assert.equal(t.typed.length, 2);
  });

  it('starts anew with another PIN', async () => {
    const t = lockOf();
    await orders(t, 'refused', 'refused');
    t.pin = '5678';
    assert.deepEqual(await orders(t, 'refused'), ['refused']);
    assert.deepEqual(t.typed, ['1234', '1234', '5678']);
  });

  it('forgets the failures once it opens', async () => {
    const t = lockOf();
    assert.deepEqual(await orders(t, 'refused', 'done', 'refused', 'refused', 'refused'), ['refused', 'done', 'refused', 'refused', 'held']);
  });

  it('types nothing without a name, a saved PIN or a read that works', async () => {
    const none = [lockOf({ name: undefined }), lockOf({ read: async () => undefined }), lockOf({ read: async () => '' }), lockOf({ read: async () => { throw new Error('closed'); } })];
    for (const t of none) {
      assert.equal(await t.lock.unlock(), 'no-pin');
      assert.equal(t.typed.length, 0);
    }
    assert.deepEqual([none[0].lock.can(), lockOf().lock.can()], [false, true]);
  });

  it('is unsure when typing throws', async () => {
    const lock = new PhoneLock({ name: () => 'dummy-name', read: async () => '1234', type: async () => { throw new Error('gone'); } });
    assert.equal(await lock.unlock(), 'unsure');
  });

  it('writes the PIN nowhere', async () => {
    const t = lockOf();
    const written: string[] = [];
    const keep = (...parts: unknown[]): void => { written.push(parts.map(String).join(' ')); };
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const before = methods.map((name) => console[name]);
    const streams = [process.stdout, process.stderr];
    const writes = streams.map((stream) => stream.write);
    let got: UnlockMade[] = [];
    try {
      for (const name of methods) console[name] = keep;
      for (const stream of streams) stream.write = ((part: unknown): boolean => { written.push(String(part)); return true; }) as typeof stream.write;
      got = await orders(t, 'refused', 'done', 'refused', 'refused', 'done');
    } finally {
      methods.forEach((name, i) => { console[name] = before[i]; });
      streams.forEach((stream, i) => { stream.write = writes[i]; });
    }
    assert.deepEqual(got, ['refused', 'done', 'refused', 'refused', 'held']);
    assert.equal(written.some((line) => line.includes('1234')), false);
  });
});
