/** A signed-out command-line tool goes to the assistant, and comes back to the operator when that fails. */

import './test-env-guard.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { authCommand } from '../src/commands/auth.js';
import { writeStanding } from '../src/lib/auth/store.js';
import { handToAssistant, reportStalledSignins } from '../src/lib/auth/assistant-signin.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-31T09:00:00.000Z');
const CONVERSATION = 'vi-0123456789ab';

let dir: string;
let originalLog: typeof console.log;
let originalError: typeof console.error;

const mark = (name: string): string => join(dir, 'auth', name);
function writeMark(name: string, text: string): void {
  mkdirSync(join(dir, 'auth'), { recursive: true });
  writeFileSync(mark(name), text);
}

beforeEach(async () => {
  dir = await createTempPaHome();
  originalLog = console.log;
  originalError = console.error;
  console.log = () => {};
  console.error = () => {};
});
afterEach(async () => {
  console.log = originalLog;
  console.error = originalError;
  await cleanup(dir);
});

describe('handToAssistant', () => {
  it('starts one turn, leaves it 3 hours, then lets the card come', async () => {
    writeStanding({ t: { conversation_id: CONVERSATION } });
    const turns: string[][] = [];
    const start = async (...a: [string, string, string]): Promise<boolean> => { turns.push(a); return true; };
    assert.equal(await handToAssistant('agy', { now: NOW, start }), true);
    assert.equal(turns[0][0], CONVERSATION);
    assert.ok(turns[0][1].length <= 80);
    assert.ok(turns[0][2].length <= 500 && !turns[0][2].includes('\n'));
    assert.equal(await handToAssistant('agy', { now: NOW + HOUR, start }), true);
    assert.equal(await handToAssistant('agy', { now: NOW + 4 * HOUR, start }), false);
    assert.equal(turns.length, 1);
    assert.equal(await handToAssistant('agy', { now: NOW + 25 * HOUR, start }), true);
    assert.equal(turns.length, 2);
  });

  it('a turn that does not start leaves the sign-in with the operator', async () => {
    let calls = 0;
    assert.equal(await handToAssistant('agy', { now: NOW, start: async () => { calls++; return true; } }), false);
    assert.equal(calls, 0, 'no sign-in conversation yet');
    writeStanding({ t: { conversation_id: CONVERSATION } });
    assert.equal(await handToAssistant('agy', { now: NOW, start: async () => false }), false);
    assert.equal(await handToAssistant('agy', { now: NOW, start: async () => { throw new Error('down'); } }), false);
    assert.equal(existsSync(mark('assistant-signin-agy')), false);
  });
});

describe('pa auth relogin and the assistant', () => {
  /** The driver's shape: a refused card ends the run failed. */
  async function run(provider: string, flags: string[], accepts: boolean, driver: 'mints' | 'no-link' | 'signed-in') {
    const seen = { cards: 0, pages: 0, asked: 0, status: '' };
    await authCommand(['relogin', '--provider', provider, '--source', 'auto', ...flags], {
      acquireRunFn: async () => ({ ok: true }),
      finishRunFn: async (_p: string, _pid: number, o: { status: string }) => { seen.status = o.status; },
      clearCooldownFn: async () => ({}),
      notifyFn: async () => { seen.pages++; return {}; },
      handToAssistantFn: async () => { seen.asked++; return accepts; },
      mintRequestFn: async () => { seen.cards++; return { requestId: 'ir-1', taskId: 'vi-1', tenantId: 't', expiresAt: '', conversationId: 'vi-1' }; },
      runReloginFn: async (_profile: unknown, io: any) => {
        if (driver === 'signed-in') return { status: 'already_logged_in' };
        if (driver === 'no-link') return { status: 'failed' };
        try { await io.mintRequest({ shape: 'S3', provider }); } catch { return { status: 'failed' }; }
        return { status: 'timeout' };
      },
    } as any);
    return seen;
  }

  it('an unattended sign-out raises no card and no page', async () => {
    assert.deepEqual(await run('claude', ['--assistant'], true, 'mints'), { cards: 0, pages: 0, asked: 1, status: 'handed_over' });
  });
  it('the card comes when the assistant cannot take it', async () => {
    assert.deepEqual(await run('claude', ['--assistant'], false, 'mints'), { cards: 1, pages: 0, asked: 1, status: 'timeout' });
  });
  it('a sign-in the operator tapped keeps its card', async () => {
    assert.deepEqual(await run('claude', [], true, 'mints'), { cards: 1, pages: 0, asked: 0, status: 'timeout' });
  });
  it('a tool that shows no link goes to the assistant, else to the operator', async () => {
    assert.deepEqual(await run('agy', [], true, 'no-link'), { cards: 0, pages: 0, asked: 1, status: 'handed_over' });
    assert.deepEqual(await run('agy', [], false, 'no-link'), { cards: 0, pages: 1, asked: 1, status: 'failed' });
  });
  it('a working sign-in clears the marks', async () => {
    writeMark('assistant-signin-agy', new Date().toISOString());
    writeMark('assistant-signin-claude', new Date().toISOString());
    writeMark('claude-signed-out', 'x');
    await run('agy', [], true, 'signed-in');
    assert.equal(existsSync(mark('assistant-signin-agy')), false);
    assert.equal(existsSync(mark('claude-signed-out')), true);
    await run('claude', [], true, 'signed-in');
    assert.equal(existsSync(mark('assistant-signin-claude')), false);
    assert.equal(existsSync(mark('claude-signed-out')), false);
  });
});

describe('reportStalledSignins', () => {
  it('speaks up after 3 hours and lets go after a day', async () => {
    const told: string[] = [];
    const notify = async (title: string): Promise<void> => { told.push(title); };
    writeMark('assistant-signin-agy', new Date(NOW).toISOString());
    await reportStalledSignins(NOW + HOUR, notify);
    assert.equal(told.length, 0);
    await reportStalledSignins(NOW + 4 * HOUR, notify);
    assert.deepEqual(told, ['I could not sign agy back in']);
    assert.ok(existsSync(mark('assistant-signin-agy')));
    await reportStalledSignins(NOW + 25 * HOUR, notify);
    assert.equal(told.length, 1);
    assert.equal(existsSync(mark('assistant-signin-agy')), false);
  });
});
