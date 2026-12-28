import './test-env-guard.js';
// P5 (bus-unify): the card arm. Mail for conversation and lane queues is
// delivered through the operator-output door (one pwa card per envelope) and
// stamped read by pa:card. R2: deps are passed as any; everything runs under a
// temp PA_HOME with a stubbed door, so no card or notification is ever sent.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  appendBusMessage,
  listBusMessages,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';

const CONV = 'conv:vi-0123456789ab';
const ROOT = 'vi-0123456789ab';
const LANE = 'lane:0_5';
const NOISE_SCRIPTS = join(__dirname, '..', '..', '..', 'projects', 'voice-inbox', 'scripts');
const PYTHON = process.env.PA_TEST_PYTHON || 'python';

/** The card writer's own machine-noise verdict ('None' = the card is kept). */
function noiseVerdict(skill: string, title: string): string {
  const code = 'import sys; sys.path.insert(0, sys.argv[1]); import machine_noise; '
    + 'print(machine_noise.classify(sys.argv[2], sys.argv[3]))';
  return execFileSync(PYTHON, ['-B', '-c', code, NOISE_SCRIPTS, skill, title], { encoding: 'utf8' }).trim();
}

const originOf = (profile: string, turn?: true) =>
  ({ machine: 'win', profile, acceptedAt: new Date().toISOString(), ...(turn ? { turn } : {}) });

let dir: string;

async function mod(): Promise<any> {
  return await import('../src/lib/bus-deliver.js');
}

interface DoorCall { subject: string; body: string; destination?: any; opts?: any }
function door(delivered = true): { calls: DoorCall[]; fn: any } {
  const calls: DoorCall[] = [];
  return {
    calls,
    fn: async (input: DoorCall) => {
      calls.push(input);
      return delivered
        ? { delivered: true, channel: 'pwa', requestedChannel: 'pwa', refId: 's-aaaaaaaaaaaa' }
        : { delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed', refId: 's-aaaaaaaaaaaa' };
    },
  };
}

function deps(d: { fn: any }, over: Record<string, unknown> = {}): any {
  return {
    loadConfigFn: async () => ({}),
    deliverOutputFn: d.fn,
    notifyFn: async () => ({ sent: true, suppressed: false }),
    ...over,
  };
}

const ctx = () => ({ now: Date.now(), everyMs: 30_000 });

beforeEach(async () => {
  dir = await createTempPaHome();
  _resetBusQueueForTest();
});
afterEach(async () => {
  _resetBusQueueForTest();
  await cleanup(dir);
});

describe('bus-deliver card arm', () => {
  it('lane queue: one card to the lane key, no originTask, stamped pa:card; second sweep sends nothing', async () => {
    const m = await mod();
    const env = await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'LANE-BODY' });
    const d = door();
    const result = await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1);
    const c = d.calls[0];
    assert.equal(c.subject, 'Message from claude@r#1');
    assert.deepEqual(c.destination, { conversation: '0_5' });
    assert.equal(c.opts.skillName, 'pa-bus');
    assert.equal(c.opts.quiet, true);
    assert.equal(c.opts.dedupKey, `bus-card:${env.id}`);
    assert.equal('originTask' in c.opts, false);
    assert.ok(c.body.startsWith('LANE-BODY'));
    assert.ok(c.body.endsWith(`\n\n(Message ${env.id} from claude@r#1. Full text: pa bus inbox ${LANE})`), c.body);
    assert.equal(result.touched, 1);
    const after = await listBusMessages(LANE);
    assert.ok((after[0].readBy ?? []).includes('pa:card'));
    await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1, 'a stamped envelope is never carded twice');
  });

  it('conversation queue: originTask is the root, destination undefined, origin label in the subject', async () => {
    const m = await mod();
    await appendBusMessage({
      from: 'mac/claude@r#1', to: CONV, body: 'CONV-BODY',
      origin: { machine: 'mac', profile: 'work', acceptedAt: new Date().toISOString() },
    });
    const d = door();
    await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1);
    assert.equal(d.calls[0].subject, 'Message from mac/claude@r#1 on mac (work)');
    assert.equal(d.calls[0].destination, undefined);
    assert.equal(d.calls[0].opts.originTask, ROOT);
  });

  it('long body is cut at 2000 characters with the truncation marker', async () => {
    const m = await mod();
    await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'x'.repeat(5000) });
    const d = door();
    await m.runBusDeliver(ctx(), deps(d));
    assert.ok(d.calls[0].body.includes(`… [TRUNCATED — pa bus inbox ${LANE} prints the full body]`));
    assert.equal(d.calls[0].body.includes('x'.repeat(2001)), false);
    assert.ok(d.calls[0].body.includes('x'.repeat(2000)));
  });

  it('member lane mail: a pa-bus-member card the writer keeps, no codes, no command, no turn', async () => {
    const m = await mod();
    const env = await appendBusMessage({
      from: 'win/claude@r#1', to: LANE, body: 'MEMBER-BODY', origin: originOf('member'),
    });
    const d = door();
    const turns: unknown[] = [];
    const result = await m.runBusDeliver(ctx(), deps(d, { followUpFn: async (x: unknown) => { turns.push(x); } }));
    assert.equal(d.calls.length, 1);
    const c = d.calls[0];
    assert.equal(c.opts.skillName, 'pa-bus-member');
    assert.equal(c.subject, "Message from Member's assistant");
    assert.equal(c.body, `MEMBER-BODY\n\n(Ref ${env.id})`);
    assert.deepEqual(c.destination, { conversation: '0_5' });
    assert.equal(noiseVerdict(c.opts.skillName, c.subject), 'None');
    assert.equal(turns.length, 0);
    assert.equal(result.touched, 1);
    const readBy = (await listBusMessages(LANE))[0].readBy ?? [];
    assert.ok(readBy.includes('pa:card'));
    assert.equal(readBy.includes('pa:turn'), false);
  });

  it('the card writer keeps an upkeep card', () => {
    assert.equal(noiseVerdict('pa-bus-member', "Member2's assistant: Upkeep hand-over test"), 'None');
  });

  it('member conversation mail: same card shape, originTask kept', async () => {
    const m = await mod();
    const env = await appendBusMessage({
      from: 'win/claude@r#1', to: CONV, body: 'MEMBER-CONV', origin: originOf('member'),
    });
    const d = door();
    await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1);
    const c = d.calls[0];
    assert.equal(c.opts.skillName, 'pa-bus-member');
    assert.equal(c.subject, "Message from Member's assistant");
    assert.equal(c.body, `MEMBER-CONV\n\n(Ref ${env.id})`);
    assert.equal(c.destination, undefined);
    assert.equal(c.opts.originTask, ROOT);
  });

  it('member mail with a long body uses the plain cut-here line and no command', async () => {
    const m = await mod();
    const env = await appendBusMessage({
      from: 'win/claude@r#1', to: LANE, body: 'x'.repeat(5000), origin: originOf('member'),
    });
    const d = door();
    await m.runBusDeliver(ctx(), deps(d));
    assert.equal(
      d.calls[0].body,
      `${'x'.repeat(2000)}\n… (cut here: the message is longer than this card holds)\n\n(Ref ${env.id})`,
    );
    assert.equal(d.calls[0].body.includes('pa bus inbox'), false);
  });

  it('member mail never starts a turn, even carrying a turn mark', async () => {
    const m = await mod();
    await appendBusMessage({ from: 'win/claude@r#1', to: LANE, body: 'MARKED', origin: originOf('member', true) });
    const d = door();
    const turns: unknown[] = [];
    await m.runBusDeliver(ctx(), deps({
      fn: async (input: DoorCall) => ({ ...(await d.fn(input)), taskId: 'vi-ba9876543210' }),
    }, { followUpFn: async (x: unknown) => { turns.push(x); } }));
    assert.equal(d.calls[0].opts.skillName, 'pa-bus-member');
    assert.equal(turns.length, 0);
    assert.equal(((await listBusMessages(LANE))[0].readBy ?? []).includes('pa:turn'), false);
  });

  it("a turn profile's mail without a turn mark renders as before under pa-bus", async () => {
    const m = await mod();
    const env = await appendBusMessage({ from: 'mac/claude@r#1', to: LANE, body: 'WORK-BODY', origin: originOf('work') });
    const d = door();
    await m.runBusDeliver(ctx(), deps(d));
    const c = d.calls[0];
    assert.equal(c.opts.skillName, 'pa-bus');
    assert.equal(c.subject, 'Message from mac/claude@r#1 on win (work)');
    assert.equal(c.body, `WORK-BODY\n\n(Message ${env.id} from mac/claude@r#1 on win (work). Full text: pa bus inbox ${LANE})`);
    assert.equal(noiseVerdict('pa-bus', 'Message from x'), 'machine-skill');
  });

  it('delivered:false stamps nothing and records the failure', async () => {
    const m = await mod();
    await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'a' });
    await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'b' });
    const d = door(false);
    const result = await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1, 'the address stops at the first failure');
    assert.equal(result.touched, 0);
    assert.equal(result.detail?.failed?.[LANE], 'send-failed');
    const after = await listBusMessages(LANE);
    assert.equal(after.some((e) => (e.readBy ?? []).includes('pa:card')), false);
  });

  const HELD = (id: string) =>
    'This message could not be shown here. It may contain a saved password, or text the inbox does not accept. '
    + `Ask your assistant to read it for you.\n\n(Ref ${id})`;

  it('member card refused for its content: a held notice without the text, and the queue moves on', async () => {
    const m = await mod();
    const { deliverOperatorOutput } = await import('../src/lib/operator-output.js');
    const bad = await appendBusMessage({
      from: 'win/claude@r#1', to: CONV, body: 'the word is SECRETX', origin: originOf('member'),
    });
    const next = await appendBusMessage({ from: 'claude@r#1', to: CONV, body: 'ORDINARY' });
    const calls: DoorCall[] = [];
    // The real door over the arm's real input; only the card writer is stubbed.
    const fn = async (input: any) => {
      calls.push(input);
      return await deliverOperatorOutput({
        ...input,
        opts: {
          ...input.opts,
          paHomeDir: dir,
          loadConfigFn: async () => ({ channels: { pwa: { default_conversation: '0_5' } } }),
          readSecretsFn: async () => ({}),
          cardFn: async (card: { body: string }) => card.body.includes('SECRETX')
            ? { ok: false, reason: 'card-failed', detail: 'refused' }
            : { ok: true },
        },
      });
    };
    // The runner disables sends; lifted here only, with the card writer stubbed.
    const disabled = process.env.PA_NOTIFY_DISABLED;
    delete process.env.PA_NOTIFY_DISABLED;
    let result: any;
    try {
      result = await m.runBusDeliver(ctx(), deps({ fn }));
    } finally {
      if (disabled !== undefined) process.env.PA_NOTIFY_DISABLED = disabled;
    }
    assert.equal(calls.length, 3);
    const held = calls[1];
    assert.equal(held.body, HELD(bad.id));
    assert.equal(JSON.stringify(held).includes('SECRETX'), false);
    assert.equal(held.subject, calls[0].subject);
    assert.equal(held.destination, calls[0].destination);
    const { appendDlqFn, ...heldOpts } = held.opts;
    assert.equal(typeof appendDlqFn, 'function');
    assert.deepEqual(heldOpts, {
      skillName: 'pa-bus-member', quiet: true, dedupKey: `bus-card-held:${bad.id}`, originTask: ROOT,
    });
    assert.ok(calls[2].body.startsWith('ORDINARY'), calls[2].body);
    assert.equal(result.touched, 2);
    assert.equal(result.detail?.failed?.[CONV], undefined);
    const after = await listBusMessages(CONV);
    for (const id of [bad.id, next.id]) {
      assert.ok((after.find((e) => e.id === id)?.readBy ?? []).includes('pa:card'), id);
    }
  });

  it('card door fully down: the member envelope stays queued and the failure is recorded', async () => {
    const m = await mod();
    const env = await appendBusMessage({
      from: 'win/claude@r#1', to: LANE, body: 'MEMBER-BODY', origin: originOf('member'),
    });
    await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'behind' });
    const d = door(false);
    const result = await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 2, 'the card and the held notice, then the address stops');
    assert.equal(d.calls[1].opts.dedupKey, `bus-card-held:${env.id}`);
    assert.equal(result.touched, 0);
    assert.equal(result.detail?.failed?.[LANE], 'send-failed');
    assert.equal((await listBusMessages(LANE)).some((e) => (e.readBy ?? []).includes('pa:card')), false);
  });

  it('card door down: only the held notice carries an appendDlqFn, so it is never queued for replay', async () => {
    const m = await mod();
    await appendBusMessage({
      from: 'win/claude@r#1', to: LANE, body: 'MEMBER-BODY', origin: originOf('member'),
    });
    const d = door(false);
    await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 2);
    assert.equal('appendDlqFn' in d.calls[0].opts, false, 'the first card keeps the retry queue');
    assert.equal(typeof d.calls[1].opts.appendDlqFn, 'function');
  });

  it('member card suppressed as a repeat: no held notice, the envelope stays queued', async () => {
    const m = await mod();
    await appendBusMessage({
      from: 'win/claude@r#1', to: LANE, body: 'MEMBER-BODY', origin: originOf('member'),
    });
    const calls: DoorCall[] = [];
    const result = await m.runBusDeliver(ctx(), deps({
      fn: async (input: DoorCall) => {
        calls.push(input);
        return { delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'card-dedup-suppressed', refId: 's-aaaaaaaaaaaa' };
      },
    }));
    assert.equal(calls.length, 1, 'no held call');
    assert.equal(result.touched, 0);
    assert.equal(result.detail?.failed?.[LANE], 'card-dedup-suppressed');
    assert.equal(((await listBusMessages(LANE))[0].readBy ?? []).includes('pa:card'), false);
  });

  it('real door refusing every card: the first card is queued for retry, the held notice is not', async () => {
    const m = await mod();
    const { deliverOperatorOutput } = await import('../src/lib/operator-output.js');
    await appendBusMessage({
      from: 'win/claude@r#1', to: LANE, body: 'MEMBER-BODY', origin: originOf('member'),
    });
    const results: any[] = [];
    const fn = async (input: any) => {
      const r = await deliverOperatorOutput({
        ...input,
        opts: {
          ...input.opts,
          paHomeDir: dir,
          loadConfigFn: async () => ({ channels: { pwa: { default_conversation: '0_5' } } }),
          readSecretsFn: async () => ({}),
          cardFn: async () => ({ ok: false, reason: 'card-failed', detail: 'down' }),
        },
      });
      results.push(r);
      return r;
    };
    const disabled = process.env.PA_NOTIFY_DISABLED;
    delete process.env.PA_NOTIFY_DISABLED;
    try {
      await m.runBusDeliver(ctx(), deps({ fn }));
    } finally {
      if (disabled !== undefined) process.env.PA_NOTIFY_DISABLED = disabled;
    }
    assert.equal(results.length, 2);
    const queued = readFileSync(join(dir, 'voice-inbox', 'delivery-dlq.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(queued.map((e) => e.ref_id), [results[0].refId]);
  });

  it('member conversation mail with a forged turn mark starts no turn', async () => {
    const m = await mod();
    await appendBusMessage({ from: 'win/claude@r#1', to: CONV, body: 'MARKED', origin: originOf('member', true) });
    const turns: unknown[] = [];
    await m.runBusDeliver(ctx(), deps(door(), {
      idleFn: () => true,
      lastOperatorAtFn: () => null,
      followUpFn: async (x: unknown) => { turns.push(x); return { status: 'started' }; },
    }));
    assert.equal(turns.length, 0);
    const readBy = (await listBusMessages(CONV))[0].readBy ?? [];
    assert.ok(readBy.includes('pa:card'));
    assert.equal(readBy.includes('pa:turn'), false);
  });

  it('the daemon source never imports worker-exec nor names executeWorker', () => {
    const src = readFileSync(join(__dirname, '..', '..', '..', 'pa', 'src', 'lib', 'bus-deliver.ts'), 'utf8');
    assert.equal(src.includes('worker-exec'), false);
    assert.equal(src.includes('executeWorker'), false);
  });
});
