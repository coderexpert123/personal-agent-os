import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTempPaHome, cleanup } from './helpers.js';
import { blackboard, type LockEntry } from '../src/blackboard.js';
import {
  SITE, TAB, endTurn, holdTurns, markTab, othersUsingBrowser, siteKey, takeTurn, workerPid, type ProcessTable,
} from '../src/lib/browser-turns.js';

// dist/tests -> dist, dist -> pa -> repo
const DIST = resolve(__dirname, '..');
const BRIDGE = resolve(DIST, '..', '..', 'projects', 'voice-inbox', 'scripts', 'screencast_bridge.mjs');
const PA_BIN = join(DIST, 'bin', 'pa.js');

let home: string;
let children: ChildProcess[] = [];

beforeEach(async () => { home = await createTempPaHome(); });
afterEach(async () => {
  for (const c of children) c.kill('SIGKILL');
  children = [];
  await cleanup(home);
});

function sleeper(): ChildProcess {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  children.push(child);
  return child;
}

const rows = async (): Promise<LockEntry[]> => JSON.parse(await readFile(join(home, 'blackboard.json'), 'utf8')).active_locks;
const seed = (list: LockEntry[]) => writeFile(join(home, 'blackboard.json'), JSON.stringify({ active_locks: list }, null, 2), 'utf8');
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Ages every row of one caller, as if it had not acted for ms. */
async function age(agent: string, ms: number): Promise<void> {
  await seed((await rows()).map((r) =>
    r.agent === agent && r.used && Date.parse(r.used) <= Date.now() ? { ...r, used: ago(ms), heartbeat: ago(ms) } : r));
}

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PA_HOME: home };
  for (const k of ['PA_BUS_ADDRESS', 'PA_WORKER_RESOURCE', 'PA_BOT_PID', 'PA_WORKER_TENANT_ROLE']) delete env[k];
  return { ...env, ...extra };
}

describe('site turns', () => {
  it('different hosts are free at once', async () => {
    assert.deepEqual(await takeTurn('a.example', { caller: 'one', pid: sleeper().pid }), { ok: true });
    assert.deepEqual(await takeTurn('b.example', { caller: 'two', pid: sleeper().pid }), { ok: true });
  });

  it('one caller at a time; freed by endTurn and by the death of its process', async () => {
    const first = sleeper();
    const second = sleeper();
    assert.deepEqual(await takeTurn('A.example', { caller: 'one', pid: first.pid }), { ok: true });
    assert.deepEqual(await takeTurn('a.example', { caller: 'two', pid: second.pid }), { ok: false, holder: 'one' });
    await endTurn('a.example', { caller: 'one' });
    assert.deepEqual(await takeTurn('a.example', { caller: 'two', pid: second.pid }), { ok: true });
    assert.equal((await takeTurn('a.example', { caller: 'one', pid: first.pid })).ok, false);
    second.kill('SIGKILL');
    await once(second, 'exit');
    assert.deepEqual(await takeTurn('a.example', { caller: 'one', pid: first.pid }), { ok: true });
  });

  it('a waiting caller gets the turn when it is released', async () => {
    await takeTurn('a.example', { caller: 'one', pid: sleeper().pid });
    const waiting = takeTurn('a.example', { caller: 'two', pid: sleeper().pid, waitMs: 5000, pollMs: 20 });
    setTimeout(() => void endTurn('a.example', { caller: 'one' }), 100);
    assert.deepEqual(await waiting, { ok: true });
  });

  it('keeps the order of arrival even when the third polls first', async () => {
    const pid = sleeper().pid;
    await takeTurn('a.example', { caller: 'one', pid });
    await takeTurn('a.example', { caller: 'two', pid });
    await new Promise((r) => setTimeout(r, 5));
    await takeTurn('a.example', { caller: 'three', pid });
    await endTurn('a.example', { caller: 'one' });
    assert.deepEqual(await takeTurn('a.example', { caller: 'three', pid }), { ok: false, holder: 'two' });
    assert.deepEqual(await takeTurn('a.example', { caller: 'two', pid }), { ok: true });
  });

  it('the holder keeps its turn while others wait in line', async () => {
    const pid = sleeper().pid;
    await takeTurn('a.example', { caller: 'one', pid });
    await takeTurn('a.example', { caller: 'two', pid });
    assert.deepEqual(await takeTurn('a.example', { caller: 'one', pid }), { ok: true });
  });

  it('an idle turn is taken over; a held one is not, and hold does not shorten it', async () => {
    const pid = sleeper().pid;
    await takeTurn('idle.example', { caller: 'one', pid });
    await takeTurn('held.example', { caller: 'one', pid, holdMs: 15 * 60_000 });
    await age('one', 6 * 60_000);
    assert.equal((await takeTurn('idle.example', { caller: 'two', pid })).ok, true);
    assert.equal((await takeTurn('held.example', { caller: 'two', pid })).ok, false);
    assert.equal(await holdTurns('one'), 1);
    const held = (await rows()).find((r) => r.resource === SITE + 'held.example')!;
    assert.ok(Date.parse(held.used!) > Date.now() + 14 * 60_000);
    assert.equal(held.heartbeat, held.used);
  });

  it('a turn idles out after 3 minutes, not sooner', async () => {
    const pid = sleeper().pid;
    await takeTurn('a.example', { caller: 'one', pid });
    await age('one', 150_000);
    assert.equal((await takeTurn('a.example', { caller: 'two', pid })).ok, false);
    await age('one', 190_000);
    assert.equal((await takeTurn('a.example', { caller: 'two', pid })).ok, true);
  });

  it('a held turn keeps its process while it lives; an unheld one moves to the new one', async () => {
    const holder = sleeper();
    const later = sleeper().pid;
    const rowPid = async (h: string) => (await rows()).find((r) => r.resource === SITE + h)!.pid;
    await takeTurn('held.example', { caller: 'one', pid: holder.pid, holdMs: 15 * 60_000 });
    await takeTurn('held.example', { caller: 'one', pid: later });
    assert.equal(await rowPid('held.example'), holder.pid);
    await takeTurn('plain.example', { caller: 'one', pid: holder.pid });
    await takeTurn('plain.example', { caller: 'one', pid: later });
    assert.equal(await rowPid('plain.example'), later);
    holder.kill('SIGKILL');
    await once(holder, 'exit');
    await takeTurn('held.example', { caller: 'one', pid: later });
    assert.equal(await rowPid('held.example'), later);
  });

  it('a store without active_locks is empty', async () => {
    await writeFile(join(home, 'blackboard.json'), '{}', 'utf8');
    assert.deepEqual(await blackboard.readRows(), []);
    assert.deepEqual(await blackboard.getActiveLocks({ quiet: true }), []);
    assert.deepEqual(await takeTurn('a.example', { caller: 'one', pid: sleeper().pid }), { ok: true });
    assert.equal((await rows()).length, 1);
  });

  it('member keys carry the tenant', () => {
    assert.equal(siteKey('A.Example', {}), 'a.example');
    assert.equal(siteKey('a.example', { PA_WORKER_TENANT_ROLE: 'member', PA_VOICE_INBOX_TENANT: 't-1' }), 't-1/a.example');
  });
});

describe('tabs', () => {
  it("refuses another caller's tab; others never includes the caller or dead processes", async () => {
    const dead = sleeper();
    const pid = sleeper().pid;
    await markTab('T1', { caller: 'one', pid });
    await markTab('T2', { caller: 'two', pid });
    await markTab('T3', { caller: 'three', pid: dead.pid });
    dead.kill('SIGKILL');
    await once(dead, 'exit');
    assert.deepEqual(await markTab('T1', { caller: 'two', pid }), { ok: false, holder: 'one' });
    assert.deepEqual((await othersUsingBrowser('one')).map((r) => r.resource), [TAB + 'T2']);
    assert.deepEqual(await markTab('T3', { caller: 'two', pid }), { ok: true });
  });

  it('the live screen reads the rows markTab writes', async () => {
    await markTab('T1', { caller: 'one', pid: sleeper().pid });
    await markTab('T2', { caller: 'two', pid: sleeper().pid });
    const bridge = await import(pathToFileURL(BRIDGE).href);
    const owners = bridge.readTabOwners({ PA_HOME: home, PA_WORKER_RESOURCE: 'one' });
    assert.deepEqual(owners.mine, ['T1']);
    assert.deepEqual([...owners.others], ['T2']);
  });
});

describe('blackboard rows of others', () => {
  it('survive every operation byte for byte', async () => {
    const unrelated = [
      { resource: 'skill-exclusive:browser-session', agent: 'run:x', pid: 999999999, heartbeat: ago(3600_000), extra: { n: 1 } },
      { resource: 'topic:1', agent: 'bot', pid: process.pid, heartbeat: ago(0), contextId: 'c' },
    ] as unknown as LockEntry[];
    await seed(unrelated);
    const pid = sleeper().pid;
    const kept = async () => JSON.stringify((await rows()).filter((r) => !r.resource.startsWith('browser-')));
    const want = JSON.stringify(unrelated);
    const steps = [
      () => takeTurn('a.example', { caller: 'one', pid }),
      () => takeTurn('a.example', { caller: 'two', pid }),
      () => markTab('T1', { caller: 'one', pid }),
      () => holdTurns('one'),
      () => othersUsingBrowser('one'),
      () => endTurn('a.example', { caller: 'one' }),
    ];
    for (const step of steps) {
      await step();
      assert.equal(await kept(), want);
    }
    // endTurn dropped only the caller's own rows of that host.
    assert.ok((await rows()).some((r) => r.agent === 'two' && r.resource === 'browser-wait:a.example'));
  });

  it('updateRows throws on a broken store', async () => {
    await writeFile(join(home, 'blackboard.json'), '{broken', 'utf8');
    await assert.rejects(blackboard.updateRows((r) => ({ rows: r, result: 0 })));
  });
});

describe('the Wingman plugin', () => {
  const script = `
    const { wingmanPlugin } = require(${JSON.stringify(join(DIST, 'src', 'lib', 'wingman-plugin.js'))});
    (async () => {
      const turn = await wingmanPlugin.turn({ tool: 'browse_step', acting: true, tabId: process.argv[1], host: 'a.example' });
      const taken = await wingmanPlugin.takenTabs();
      const lock = await wingmanPlugin.lockCheck();
      process.stderr.write('RESULT' + JSON.stringify({ turn, taken, lock }));
    })();`;
  const run = (tabId: string) => {
    const r = spawnSync(process.execPath, ['-e', script, tabId], {
      env: childEnv({ PA_WORKER_RESOURCE: 'me' }), encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    const [logged, result] = r.stderr.split('RESULT');
    return { stdout: r.stdout, logged, ...JSON.parse(result) };
  };

  it('writes nothing to stdout and reports other tabs', async () => {
    // Rows that would make the blackboard's own readers log.
    await seed([
      { resource: 'browser-tab:GONE', agent: 'x', pid: 999999999, heartbeat: ago(0), used: ago(0) },
      { resource: 'topic:1', agent: 'bot', pid: process.pid, heartbeat: ago(6 * 60_000) },
    ]);
    await markTab('THEIRS', { caller: 'other', pid: process.pid });
    const out = run('MINE');
    assert.equal(out.stdout, '');
    assert.equal(out.logged, '');
    assert.deepEqual(out.turn, { ok: true });
    assert.deepEqual(out.taken, ['THEIRS']);
  });

  it("refuses another caller's tab with the fixed sentence", async () => {
    await markTab('THEIRS', { caller: 'other', pid: process.pid });
    assert.deepEqual(run('THEIRS').turn, {
      ok: false, message: 'That tab belongs to another conversation. Open your own with wingman_page.',
    });
  });

  it('writes the rows again after they were given back within 30 s', async () => {
    const again = `
      const { wingmanPlugin } = require(${JSON.stringify(join(DIST, 'src', 'lib', 'wingman-plugin.js'))});
      const { blackboard } = require(${JSON.stringify(join(DIST, 'src', 'blackboard.js'))});
      const call = () => wingmanPlugin.turn({ tool: 't', acting: true, tabId: 'T1', host: 'a.example' });
      const list = async () => (await blackboard.readRows()).map((r) => r.resource + ' ' + r.used).sort();
      (async () => {
        await call();
        const first = await list();
        await new Promise((r) => setTimeout(r, 20));
        await call();
        const second = await list();
        await blackboard.updateRows(() => ({ rows: [], result: 0 }));
        await call();
        process.stderr.write('RESULT' + JSON.stringify({ first, second, third: await list() }));
      })();`;
    const r = spawnSync(process.execPath, ['-e', again], {
      env: childEnv({ PA_WORKER_RESOURCE: 'me' }), encoding: 'utf8', timeout: 60_000,
    });
    const out = JSON.parse(r.stderr.split('RESULT')[1]);
    assert.deepEqual(out.second, out.first, 'a row used under 30 s ago is not written again');
    assert.equal(out.third.length, 2, 'rows given back are taken again');
  });

  it('a broken blackboard.json never stops browser work, silently on stdout', async () => {
    await writeFile(join(home, 'blackboard.json'), '{broken', 'utf8');
    const out = run('MINE');
    assert.equal(out.stdout, '');
    assert.equal(out.logged, '', 'an unreadable store must not be logged on the plugin path');
    assert.deepEqual(out.turn, { ok: true });
    assert.deepEqual(out.taken, []);
    assert.deepEqual(out.lock, { ok: true });
  });
});

describe('who the caller is', () => {
  const table = (list: Array<[number, number, string]>): ProcessTable =>
    new Map(list.map(([pid, parentPid, cmdline]) => [pid, { parentPid, cmdline }]));

  it('walks past shells, env, timeout, python and pa to the worker CLI', async () => {
    const chain = table([
      [10, 1, 'node /opt/tools/claude/cli.js'],
      [11, 10, '-zsh'],
      [12, 11, '/usr/bin/env timeout 30 x'],
      [13, 12, 'timeout 30 python3 a.py'],
      [14, 13, '/opt/Python.app/Contents/MacOS/Python a.py'],
      [15, 14, '/usr/local/bin/node /x/pa/dist/bin/pa.js run s'],
      [16, 15, '"C:\\Program Files\\nodejs\\node.exe" "C:\\x\\pa.js" browser turn a'],
      [17, 16, 'bash -c x'],
      [20, 1, '/bin/sh -c x'],
    ]);
    assert.equal(await workerPid(17, chain), 10);
    assert.equal(await workerPid(20, chain), 20, 'nothing found: the start');
    // Only the script node runs makes it `pa`, not a word further along.
    const talking = table([[10, 1, 'node /opt/tools/cli.js -p ask pa to hold /x/pa.js'], [11, 10, 'zsh']]);
    assert.equal(await workerPid(11, talking), 10);
    const spaced = table([[10, 1, 'claude'], [11, 10, '/usr/bin/node /Users/x/My Tools/pa/dist/bin/pa.js run s']]);
    assert.equal(await workerPid(11, spaced), 10);
  });

  it('the command and the Wingman server, each under a shell, name the same caller and process', async () => {
    const node = JSON.stringify(process.execPath);
    const viaShells = (command: string) => {
      const env = childEnv({});
      const r = spawnSync('/bin/sh', ['-c', `bash -c '${command}; true'; true`], { env, encoding: 'utf8', timeout: 60_000 });
      assert.equal(r.status, 0, r.stderr);
    };
    viaShells(`${node} ${JSON.stringify(PA_BIN)} browser turn a.example --minutes 5`);
    const script = join(home, 'mcp.js');
    await writeFile(script, `require(${JSON.stringify(join(DIST, 'src', 'lib', 'wingman-plugin.js'))}).wingmanPlugin
      .turn({ tool: 't', acting: true, tabId: 'T1', host: 'b.example' });`, 'utf8');
    viaShells(`${node} ${JSON.stringify(script)}`);
    const all = await rows();
    const cli = all.find((r) => r.resource === SITE + 'a.example')!;
    assert.equal(cli.agent, `pid:${process.pid}`);
    assert.equal(cli.pid, process.pid);
    assert.equal(all.find((r) => r.resource === TAB + 'T1')!.agent, `pid:${process.pid}`);
  });
});

describe('which of a caller\'s tabs is current', () => {
  const newest = async (caller: string) =>
    (await rows()).filter((r) => r.resource.startsWith(TAB) && r.agent === caller)
      .sort((a, b) => Date.parse(b.used!) - Date.parse(a.used!))[0].resource.slice(TAB.length);

  it('going back to an earlier tab within 30 s is written; a hold keeps the order', async () => {
    const before = process.env.PA_BUS_ADDRESS;
    process.env.PA_BUS_ADDRESS = 'conv:one';
    try {
      const { wingmanPlugin } = await import('../src/lib/wingman-plugin.js');
      const use = async (tabId: string) => {
        await new Promise((r) => setTimeout(r, 5));
        assert.deepEqual(await wingmanPlugin.turn({ tool: 't', acting: false, tabId, host: '' }), { ok: true });
      };
      await use('opener');
      await use('popup');
      assert.equal(await newest('conv:one'), 'popup');
      await use('opener');
      assert.equal(await newest('conv:one'), 'opener');
      const written = (await rows()).find((r) => r.resource === TAB + 'opener')!.used;
      await use('opener');
      assert.equal((await rows()).find((r) => r.resource === TAB + 'opener')!.used, written, 'the current tab is not written again');
      assert.equal(await holdTurns('conv:one'), 2);
      assert.equal(await newest('conv:one'), 'opener');
    } finally {
      if (before === undefined) delete process.env.PA_BUS_ADDRESS; else process.env.PA_BUS_ADDRESS = before;
    }
  });
});

describe('pa browser turn/done/hold', () => {
  const pa = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [PA_BIN, 'browser', ...args], {
      env: childEnv({ PA_WORKER_RESOURCE: 'me', ...extra }), encoding: 'utf8', timeout: 60_000,
    });
  const last = (stdout: string) => JSON.parse(stdout.trim().split('\n').pop()!);

  it('takes a turn that outlives the command, holds it and gives it back', async () => {
    const turn = pa(['turn', 'https://Example.com/x', '--minutes', '15']);
    assert.equal(turn.status, 0, turn.stderr);
    assert.deepEqual(last(turn.stdout), { ok: true });
    const row = (await rows()).find((r) => r.resource === SITE + 'example.com')!;
    assert.equal(row.pid, process.pid, 'the row names the caller of pa, which outlives the command');
    assert.deepEqual(last(pa(['hold']).stdout), { ok: true, held: 1 });
    const other = pa(['turn', 'example.com', '--wait', '0'], { PA_WORKER_RESOURCE: 'you' });
    assert.equal(other.status, 1);
    assert.deepEqual(last(other.stdout), { ok: false, error: 'Another conversation is working on example.com.' });
    assert.equal(pa(['done', 'example.com']).status, 0);
    assert.equal(pa(['turn', 'example.com', '--wait', '0'], { PA_WORKER_RESOURCE: 'you' }).status, 0);
  });

  it('takes no notice of PA_BOT_PID', async () => {
    pa(['turn', 'a.example'], { PA_BOT_PID: String(sleeper().pid) });
    assert.equal((await rows()).find((r) => r.resource === SITE + 'a.example')!.pid, process.pid);
  });

  it('exits 2 on a bad host or option', () => {
    for (const args of [['turn'], ['turn', 'a b'], ['turn', 'a.example', '--minutes', '21'], ['done', 'x/y']]) {
      assert.equal(pa(args).status, 2, args.join(' '));
    }
  });
});
