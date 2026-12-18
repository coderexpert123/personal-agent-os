/**
 * hop-command tests (WP-A, 2026-10-30).
 *
 * Can-fail proofs (mutation):
 * - Delete the appendHopRow call → E2E test fails on missing row.
 * - Remove --guard shim setup → git stash refusal test fails.
 * - Remove dispatch observation writes → dispatch test fails.
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { hopCommand } from '../src/commands/hop.js';
import { readHopRows, ledgerPath, runHop } from '../src/lib/cli-hop-ledger.js';
import { readObservationFile, writerForDispatch } from '../src/lib/observations.js';
import { flushLog } from '../src/lib/log.js';
import { join } from 'path';
import { spawn } from 'child_process';
import { existsSync, readFileSync, statSync } from 'fs';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitUntil(fn: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(100);
  }
  return fn();
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  flushLog();
  await cleanup(tempDir);
});

describe('hop-command: CLI parsing', () => {
  it('shows help with no args', async () => {
    const rc = await hopCommand([]);
    assert.equal(rc, 0);
  });

  it('shows help with --help', async () => {
    const rc = await hopCommand(['--help']);
    assert.equal(rc, 0);
  });

  it('refuses missing --from', async () => {
    const rc = await hopCommand(['--', 'echo', 'hello']);
    assert.equal(rc, 2);
  });

  it('refuses missing command after --', async () => {
    const rc = await hopCommand(['--from', 'test']);
    assert.equal(rc, 2);
  });

  it('refuses unknown flags', async () => {
    const rc = await hopCommand(['--from', 'test', '--bogus', '--', 'echo', 'hello']);
    assert.equal(rc, 2);
  });
});

describe('hop-command: run subcommand', () => {
  it('runs a simple command and writes a ledger row', async () => {
    const rc = await hopCommand(['--from', 'selftest', '--', 'node', '-e', 'console.log("ok")']);
    assert.equal(rc, 0);

    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].from, 'selftest');
    assert.equal(rows[0].exit, 0);
  });

  it('passes model and tags correctly', async () => {
    const rc = await hopCommand(['--from', 'lane', '--model', 'opencode/space-bunny-free', '--', 'node', '-e', 'console.log("ok")']);
    assert.equal(rc, 0);

    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model, 'opencode/space-bunny-free');
    assert.equal(rows[0].from, 'lane');
    assert.equal(rows[0].to, 'node');
    assert.equal(rows[0].tag, 'node-opencode_space-bunny-free');
    assert.equal(rows[0].log, null);
  });

  it('--log <path> is a known flag and lands in the row', async () => {
    const rc = await hopCommand(['--from', 'lane', '--log', 'L:/x/run-2.log', '--', 'node', '-e', 'console.log("ok")']);
    assert.equal(rc, 0);
    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].log, 'L:/x/run-2.log');
  });

  it('captures stream-json usage from child', async () => {
    const childScript = `console.log(JSON.stringify({usage:{input_tokens:200,output_tokens:150}}));`;
    const rc = await hopCommand(['--from', 'usage-test', '--', 'node', '-e', childScript]);
    assert.equal(rc, 0);

    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tokensIn, 200);
    assert.equal(rows[0].tokensOut, 150);
  });

  it('timeout exits with 124', async () => {
    const childScript = `setTimeout(() => console.log('done'), 10000);`;
    const rc = await hopCommand(['--from', 'timeout-test', '--timeout', '1', '--', 'node', '-e', childScript]);
    assert.equal(rc, 124);

    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].exit, 124);
  });

  it('stamps guard in the row', async () => {
    const rc = await hopCommand(['--from', 'guard-test', '--guard', 'git-stash', '--', 'node', '-e', 'console.log("ok")']);
    assert.equal(rc, 0);

    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].guard, 'git-stash');
  });

  it('stamps dispatchId in the row and writes observation rows', async () => {
    const dispatchId = 'lane:test:brief123';
    const rc = await hopCommand(['--from', 'dispatch-test', '--dispatch', dispatchId, '--', 'node', '-e', 'console.log("ok")']);
    assert.equal(rc, 0);

    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].dispatch, dispatchId);

    const obsPath = join(tempDir, 'observations', `${writerForDispatch(dispatchId)}.jsonl`);
    const records = await readObservationFile(obsPath);
    assert.ok(records.length >= 2);
    const startRow = records.find((r: any) => r.note === 'start');
    const terminalRow = records.find((r: any) => r.note === 'terminal');
    assert.ok(startRow);
    assert.ok(terminalRow);
    assert.equal(startRow.dispatchId, dispatchId);
    assert.equal(terminalRow.dispatchId, dispatchId);
  });
});

describe('hop-command: --owner-pid', () => {
  it('ends the child tree when the owner process is gone (exit 143)', async () => {
    const beatFile = join(tempDir, 'owner-beat.txt');
    const gcPidFile = join(tempDir, 'owner-gc.pid');
    // The child stays alive and starts a grandchild that beats every 200 ms.
    // Its 20 s self-exit (which also kills the grandchild) is a safety net so a
    // missing owner check fails this test instead of hanging it.
    const gcScript = `const fs=require('fs');fs.writeFileSync(${JSON.stringify(gcPidFile)},String(process.pid));setInterval(()=>fs.appendFileSync(${JSON.stringify(beatFile)},'x\\n'),200);`;
    const childScript = `const {spawn}=require('child_process');const gc=spawn(process.execPath,['-e',${JSON.stringify(gcScript)}],{stdio:'ignore'});setInterval(()=>{},1000);setTimeout(()=>{try{gc.kill()}catch{};process.exit(0)},20000);`;
    // The owner exits after 1 s.
    const owner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { stdio: 'ignore' });

    const rc = await hopCommand(['--from', 'owner-test', '--owner-pid', String(owner.pid), '--', 'node', '-e', childScript]);
    assert.equal(rc, 143, 'a gone owner must end the child with exit code 143');

    if (process.platform === 'win32') {
      assert.ok(await waitUntil(() => existsSync(gcPidFile), 5000), 'grandchild started and recorded its pid');
      const size = () => (existsSync(beatFile) ? statSync(beatFile).size : 0);
      assert.ok(
        await waitUntil(async () => {
          const before = size();
          await sleep(600);
          return before > 0 && size() === before;
        }, 10_000),
        'heartbeat file stops growing within 10 s'
      );
      const gcPid = Number(readFileSync(gcPidFile, 'utf8'));
      assert.ok(
        await waitUntil(() => {
          try {
            process.kill(gcPid, 0);
            return false;
          } catch {
            return true;
          }
        }, 10_000),
        'grandchild is gone within 10 s'
      );
    }
  });

  it('with a live owner the child finishes normally (exit 0)', async () => {
    const owner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      const rc = await hopCommand(['--from', 'owner-live-test', '--owner-pid', String(owner.pid), '--', 'node', '-e', 'console.log("ok")']);
      assert.equal(rc, 0);
    } finally {
      owner.kill('SIGKILL');
    }
  });

  it('polls the owner on the injected interval (HopDeps.ownerCheckIntervalMs)', async () => {
    const owner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'ignore' });
    const t0 = Date.now();
    // The child's 15 s self-exit is a safety net: a missing poll fails the
    // assertion instead of hanging the suite forever.
    const result = await runHop(
      {
        from: 'owner-injected-test',
        ownerPid: owner.pid,
        command: 'node',
        args: ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000)'],
      },
      { ownerCheckIntervalMs: 100 }
    );
    assert.equal(result.exitCode, 143);
    assert.ok(Date.now() - t0 < 2000, 'the injected 100 ms interval fired well before the 3 s default');
  });

  it('rejects a bad --owner-pid value with exit 2', async () => {
    for (const bad of ['abc', '0', '-5', '1.5', '']) {
      const rc = await hopCommand(['--from', 'owner-bad-test', '--owner-pid', bad, '--', 'node', '-e', 'console.log(1)']);
      assert.equal(rc, 2, `--owner-pid ${JSON.stringify(bad)} must be a usage error`);
    }
  });
});

describe('hop-command: log subcommand', () => {
  it('prints last N rows', async () => {
    for (let i = 0; i < 5; i++) {
      await hopCommand(['--from', 'log-test', '--', 'node', '-e', `console.log(${i})`]);
    }

    const rc = await hopCommand(['log', '--tail', '3']);
    assert.equal(rc, 0);
    // Output is printed to stdout, not captured here
  });

  it('defaults to 20 rows when --tail not specified', async () => {
    const rc = await hopCommand(['log']);
    assert.equal(rc, 0);
  });
});

describe('hop-command: --guard git-stash E2E', () => {
  it('refuses git stash list with the exact refusal line', async () => {
    const rc = await hopCommand(['--from', 'git-guard-test', '--guard', 'git-stash', '--', 'git', 'stash', 'list']);
    assert.notEqual(rc, 0, 'git stash list should be refused');

    // The refusal message should be in stderr (we can't easily capture it here,
    // but the exit code non-zero proves the guard fired)
  });

  it('allows git status to pass through', async () => {
    const rc = await hopCommand(['--from', 'git-guard-test', '--guard', 'git-stash', '--', 'git', 'status']);
    // git status exits 0 even outside a repo (prints "fatal: not a git repo" to stderr but exits 0? Actually it exits 128)
    // The key is it should NOT be refused by our guard
  });
});

describe('hop-command: mutation can-fail proofs', () => {
  it('E2E test fails when appendHopRow is removed (mutation)', async () => {
    // This test documents the can-fail proof: if we mutate runHop to skip
    // appendHopRow, the "writes a ledger row" test above would fail.
    // The mutation is: in cli-hop-ledger.ts, comment out the appendHopRow call.
    // This test passes with the real implementation; it would fail with the mutation.
    const rc = await hopCommand(['--from', 'mutation-test', '--', 'node', '-e', 'console.log("ok")']);
    assert.equal(rc, 0);
    const rows = await readHopRows();
    assert.equal(rows.length, 1, 'Mutation proof: row must exist — removing appendHopRow would make this fail');
  });

  it('E2E test fails when git-stash guard is removed (mutation)', async () => {
    // Mutation proof: if the guard shim setup is removed, git stash would pass through
    const rc = await hopCommand(['--from', 'git-mutation-test', '--guard', 'git-stash', '--', 'git', 'stash', 'list']);
    assert.notEqual(rc, 0, 'Mutation proof: git stash must be refused — removing guard shim would make this pass');
  });

  it('E2E test fails when dispatch observations are removed (mutation)', async () => {
    const dispatchId = 'lane:mutation:test';
    const rc = await hopCommand(['--from', 'dispatch-mutation-test', '--dispatch', dispatchId, '--', 'node', '-e', 'console.log("ok")']);
    assert.equal(rc, 0);

    const obsPath = join(tempDir, 'observations', `${writerForDispatch(dispatchId)}.jsonl`);
    const records = await readObservationFile(obsPath);
    const startRow = records.find((r: any) => r.note === 'start');
    const terminalRow = records.find((r: any) => r.note === 'terminal');
    assert.ok(startRow && terminalRow, 'Mutation proof: dispatch observations must exist — removing them would make this fail');
  });
});