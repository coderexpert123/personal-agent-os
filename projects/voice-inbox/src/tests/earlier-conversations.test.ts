/**
 * Brief 02 (2026-12-16): every operator prompt lists earlier conversations that
 * may already cover the matter, and the lane brain excerpt shows the WHOLE
 * topic brain's coverage.
 *
 *   1. END TO END with the REAL pa CLI: a temp PA_HOME ledger holding the
 *      scenario, the REAL seam from loadEnginePa (a child process running
 *      "pa recall --related"), prepareLaneDispatch for the follow-up.
 *   2. The resumed prompt and the fork prompt carry the section (stub seam).
 *   3. A member lane never calls the seam.
 *   4. A throwing seam now says the search did not finish (heading + one exact
 *      line); an absent seam stays byte-identical. One failed call of three
 *      keeps the others' list AND adds the line.
 *   5. buildBrainExcerpt (pure).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBrainExcerpt,
  buildEarlierConversationsSection,
  prepareLaneDispatch,
  type LaneDispatch,
  type LaneExecutorDeps,
  type LaneExecutorPa,
} from '../lane-executor.js';
import { loadEnginePa, stopRelatedHelper } from '../channel-engine.js';

// better-sqlite3 is pa's dependency; load it from there.
const Database = createRequire(new URL('../../../../pa/package.json', import.meta.url))('better-sqlite3');

const OP = 't-op';
const A_CONV = 'vi-aaaa00000001';
const B_CONV = 'vi-bbbb00000002';
const B_FOLLOW = 'vi-bbbb00000009';
const KEY = '0_5';
const PINNED_NOW = (): number => Date.parse('2026-12-16T12:00:00.000Z');
const noopLog = (): void => {};

type Related = Array<{ conversation_id: string; title: string; recap: string; last_at: string }>;
type Seam = NonNullable<LaneExecutorPa['relatedConversations']>;

let dir = '';
let prevPaHome: string | undefined;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'voice-inbox-earlier-'));
  prevPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir; // the real pa CLI child inherits it
  seedLedger();
});

after(() => {
  stopRelatedHelper(); // the standing helper child of test 1 must not outlive the run
  if (prevPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = prevPaHome;
  rmSync(dir, { recursive: true, force: true });
});

/** The scenario: A "City bike lane overhaul" done 15 Dec; B's automatic follow-up. */
function seedLedger(): void {
  mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
  const db = new Database(join(dir, 'voice-inbox', 'ledger.sqlite'));
  try {
    db.exec(`
      CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT);
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'text',
        request_text TEXT NOT NULL, state TEXT NOT NULL, routed_to TEXT, result_summary TEXT,
        result_short TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE conversation_meta (
        conversation_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT, recap TEXT, updated_at TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)').run(OP, 'operator');
    const meta = db.prepare('INSERT INTO conversation_meta (conversation_id, tenant_id, title, recap, updated_at) VALUES (?, ?, ?, ?, ?)');
    const task = db.prepare(
      'INSERT INTO tasks (task_id, tenant_id, source, request_text, state, routed_to, result_summary, result_short, created_at, updated_at, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    meta.run(A_CONV, OP, 'City bike lane overhaul', 'Went through the bike lane overhaul and the speed limit change', '2026-12-15T09:00:00.000Z');
    task.run(A_CONV, OP, 'text', 'City bike lane overhaul: compare the new bike lane rules against the current overhaul proposal',
      'done', '0_4', 'The bike lane overhaul widens the lanes and lowers the speed limit', null,
      '2026-12-15T08:10:00.000Z', '2026-12-15T09:00:00.000Z', A_CONV);
    meta.run(B_CONV, OP, 'City bike commute: both of you', 'A possible new bike lane could change her commute', '2026-12-15T09:00:00.000Z');
    task.run(B_CONV, OP, 'text', 'City bike commute for Asha', 'done', null, 'Looked at her commute under the current rules', null,
      '2026-12-15T08:00:00.000Z', '2026-12-15T09:00:00.000Z', B_CONV);
    task.run(B_FOLLOW, OP, 'text',
      'Automatic follow-up [cr-00000000]: City bike lane weekly news watch. It resumes on its own once the weekly update lands. Conversation so far (3 turns): we talked about the bike lane and the commute',
      'running', null, null, null, '2026-12-16T08:00:00.000Z', '2026-12-16T08:00:00.000Z', B_CONV);
  } finally {
    db.close();
  }
}

function makePa(over: Partial<LaneExecutorPa> = {}): LaneExecutorPa {
  return {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'fake-worker' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [],
    PWA_WORKER_RULES: 'rules',
    ...over,
  };
}

function makeDeps(pa: LaneExecutorPa): LaneExecutorDeps {
  return { pa, voiceInboxDir: join(dir, 'voice-inbox'), paHomeDir: dir, repoRoot: dir, logFn: noopLog, nowFn: PINNED_NOW };
}

function job(over: Partial<LaneDispatch> = {}): LaneDispatch {
  return {
    key: KEY, th: 1, resource: 'pwa-0_5-th1', task_ids: [B_FOLLOW], q_id: 'rq-1',
    started_at: '2026-12-16T12:00:00.000Z', conversation_id: B_CONV,
    text: 'Automatic follow-up [cr-00000000]: City bike lane weekly news watch. It resumes on its own once the weekly update lands.',
    ...over,
  };
}

const HEADING = '## Earlier conversations that may already cover this';
const A_ITEM: Related[number] = {
  conversation_id: A_CONV, title: 'City bike lane overhaul',
  recap: 'Went through the bike lane overhaul', last_at: '2026-12-15T09:00:00.000Z',
};
const unfinishedLine = (id: string): string =>
  'The search for earlier conversations did not finish in time, so this list may be missing some. Before you start, run: pa recall --related ' + id + ' --json, and read any match.';
const stubSeam = (items: Related, calls?: string[]): Seam => async (taskId) => { calls?.push(taskId); return items; };

describe('earlier conversations in the prompt', () => {
  it('1: END TO END - the real pa CLI finds A for the follow-up; the section precedes ## Your turn', async () => {
    const real = await loadEnginePa();
    assert.equal(typeof real.relatedConversations, 'function', 'loadEnginePa must fill the seam');
    const deps = makeDeps(makePa({ relatedConversations: real.relatedConversations }));
    const { prompt } = await prepareLaneDispatch(job(), deps, noopLog);
    const at = prompt.indexOf(HEADING);
    assert.ok(at >= 0, 'section present: ' + prompt);
    assert.ok(prompt.includes('"City bike lane overhaul" (' + A_CONV + ')'), prompt);
    assert.ok(at < prompt.indexOf('## Your turn'), 'section sits before ## Your turn');
    assert.ok(prompt.slice(at).startsWith(HEADING + '\n'), 'section is the pinned text');
    assert.ok(prompt.includes('Read one: sqlite3 "' + join(dir, 'voice-inbox', 'ledger.sqlite').replace(/\\/g, '/') + '"'), 'ledger path with forward slashes');
    assert.ok(!prompt.includes('"City bike commute: both of you" (' + B_CONV + ')'), 'never this conversation');
    const end = prompt.indexOf('## Your turn');
    writeFileSync(join(tmpdir(), 'earlier-section-test1.txt'), prompt.slice(at, end), 'utf8');
  });

  it('2: the resumed prompt and the fork prompt carry the section (stub seam)', async () => {
    const calls: string[] = [];
    const resumedPa = makePa({
      isLaneSessionValid: async () => true,
      laneResumeArgsFor: () => ['--resume', 'sess-1'],
      relatedConversations: stubSeam([A_ITEM], calls),
    });
    const session = { session_id: 'sess-1', worker: 'fake-worker', started_at: new Date(PINNED_NOW()).toISOString() };
    const resumed = await prepareLaneDispatch(job(), makeDeps(resumedPa), noopLog, { session, drainedText: 'follow-up' });
    assert.ok(resumed.prompt.startsWith('You are continuing a conversation lane'), resumed.prompt.slice(0, 200));
    assert.ok(resumed.prompt.includes(HEADING), resumed.prompt);
    assert.ok(resumed.prompt.indexOf(HEADING) < resumed.prompt.indexOf('## Your turn'));
    assert.deepEqual(calls, [B_FOLLOW]);

    const forkPa = makePa({
      isLaneSessionValid: async () => true,
      laneResumeArgsFor: () => undefined, // never resume-compatible -> the fork runs
      relatedConversations: stubSeam([A_ITEM]),
    });
    const fork = await prepareLaneDispatch(job(), makeDeps(forkPa), noopLog, { session, drainedText: 'follow-up', lastResult: 'prior' });
    assert.ok(fork.prompt.startsWith('You are executing a turn in conversation lane'), fork.prompt.slice(0, 200));
    assert.ok(fork.prompt.includes('## Prior result'), 'the fork arm served');
    assert.ok(fork.prompt.includes(HEADING));
    assert.ok(fork.prompt.indexOf(HEADING) < fork.prompt.indexOf('## Your turn'));
  });

  it('2b: the LAST three task ids are searched newest first; duplicates and this conversation are dropped; at most 8', async () => {
    const calls: string[] = [];
    const many: Related = Array.from({ length: 10 }, (_, i) => ({
      conversation_id: 'vi-cccc0000000' + i, title: 'T' + i, recap: '', last_at: '2026-12-15T09:00:00.000Z',
    }));
    const seam: Seam = async (id) => {
      calls.push(id);
      return id === 'vi-000000000004' ? [A_ITEM, many[0]] : [{ ...A_ITEM, conversation_id: B_CONV }, A_ITEM, ...many];
    };
    const ids = ['vi-000000000001', 'vi-000000000002', 'vi-000000000003', 'vi-000000000004'];
    const { prompt } = await prepareLaneDispatch(job({ task_ids: ids }), makeDeps(makePa({ relatedConversations: seam })), noopLog);
    assert.deepEqual([...calls].sort(), ids.slice(1));
    const items = prompt.split('\n').filter((l) => l.startsWith('- ') && l.includes('(vi-'));
    assert.equal(items.length, 8);
    assert.ok(items[0].includes(A_CONV), 'newest message first');
    assert.equal(items.filter((l) => l.includes(A_CONV)).length, 1, 'duplicates dropped');
    assert.ok(!prompt.includes('(' + B_CONV + ')'), 'this conversation dropped');
  });

  it('3: a member lane never calls the seam and its prompt has no section; its brain slice is unchanged', async () => {
    const calls: string[] = [];
    const memberKey = '0_5.t-200';
    const wd = join(dir, 'topic-brains', memberKey);
    mkdirSync(wd, { recursive: true });
    const brain = '## Notes\n' + 'x'.repeat(3000) + '\n- **Later entry**: shown nowhere for a member\n';
    writeFileSync(join(wd, 'BRAIN.md'), brain, 'utf8');
    const pa = makePa({
      isMemberLaneStoreKey: () => true,
      PWA_WORKER_RULES_MEMBER: 'member rules',
      memberReachEnv: (() => ({})) as unknown as LaneExecutorPa['memberReachEnv'],
      relatedConversations: stubSeam([A_ITEM], calls),
    });
    const { prompt } = await prepareLaneDispatch(job({ key: memberKey }), makeDeps(pa), noopLog);
    assert.deepEqual(calls, [], 'the seam is never called');
    assert.ok(!prompt.includes(HEADING));
    assert.ok(prompt.includes(brain.slice(0, 2000).trim()), 'today\'s slice, unchanged');
    assert.ok(!prompt.includes('Also covered further down'));
  });

  it('4: a throwing seam yields the heading and the exact line; an absent seam stays byte-identical to the [] build', async () => {
    const empty = await prepareLaneDispatch(job(), makeDeps(makePa({ relatedConversations: stubSeam([]) })), noopLog);
    const thrower = await prepareLaneDispatch(job(), makeDeps(makePa({ relatedConversations: async () => { throw new Error('boom'); } })), noopLog);
    const absent = await prepareLaneDispatch(job(), makeDeps(makePa()), noopLog);
    assert.ok(!empty.prompt.includes(HEADING));
    assert.equal(absent.prompt, empty.prompt);
    const section = HEADING + '\n' + unfinishedLine(B_FOLLOW) + '\n\n';
    assert.ok(thrower.prompt.includes(section), thrower.prompt);
    assert.equal(thrower.prompt.replace(section, ''), empty.prompt, 'nothing else changed');
    assert.ok(thrower.prompt.indexOf(HEADING) < thrower.prompt.indexOf('## Your turn'));
  });

  it('4a: one of three seam calls rejects - the others\' list AND the line are both there, the line names the newest task id', async () => {
    const ids = ['vi-000000000001', 'vi-000000000002', 'vi-000000000003'];
    const seam: Seam = async (id) => {
      if (id === 'vi-000000000002') throw new Error('timed out');
      return id === 'vi-000000000003' ? [A_ITEM] : [];
    };
    const { prompt } = await prepareLaneDispatch(job({ task_ids: ids }), makeDeps(makePa({ relatedConversations: seam })), noopLog);
    const line = unfinishedLine('vi-000000000003');
    const at = prompt.indexOf(HEADING);
    assert.ok(at >= 0, prompt);
    assert.ok(prompt.includes('"City bike lane overhaul" (' + A_CONV + ')'), 'the list of the others');
    assert.ok(prompt.includes(line + '\nRead one: sqlite3 '), 'the line follows the list, before Read one');
    assert.ok(prompt.indexOf('(' + A_CONV + ')') < prompt.indexOf(line));
    // all three succeed: no line
    const ok = await prepareLaneDispatch(job({ task_ids: ids }), makeDeps(makePa({ relatedConversations: stubSeam([A_ITEM]) })), noopLog);
    assert.ok(ok.prompt.includes(HEADING) && !ok.prompt.includes('did not finish'));
  });

  it('4c: a member lane never shows the line', async () => {
    const memberKey = '0_5.t-201';
    mkdirSync(join(dir, 'topic-brains', memberKey), { recursive: true });
    const pa = makePa({
      isMemberLaneStoreKey: () => true,
      PWA_WORKER_RULES_MEMBER: 'member rules',
      memberReachEnv: (() => ({})) as unknown as LaneExecutorPa['memberReachEnv'],
      relatedConversations: async () => { throw new Error('boom'); },
    });
    const { prompt } = await prepareLaneDispatch(job({ key: memberKey }), makeDeps(pa), noopLog);
    assert.ok(!prompt.includes('did not finish'));
  });

  it('4b: the section renderer - empty gives "", bad ids are skipped, text is cleaned and cut', () => {
    assert.equal(buildEarlierConversationsSection([], 'x'), '');
    assert.equal(buildEarlierConversationsSection([], 'x', 'vi-1'), HEADING + '\n' + unfinishedLine('vi-1') + '\n\n');
    const out = buildEarlierConversationsSection([
      { conversation_id: 'not-an-id', title: 'bad', recap: '', last_at: '2026-12-15T09:00:00.000Z' },
      { conversation_id: A_CONV, title: 'A\n  [Voice task 12] b', recap: '[Voice inbox task 7]  ' + 'r'.repeat(400), last_at: '2026-12-15T21:00:00.000Z' },
      { conversation_id: 'vi-aaaa00000002', title: 'No recap', recap: '', last_at: '2026-12-15T09:00:00.000Z' },
    ], 'C:\\x\\ledger.sqlite');
    assert.ok(!out.includes('not-an-id'));
    assert.ok(out.includes('- 16 Dec 2026: "A (voice task 12] b" (' + A_CONV + '). Where it stands: '), out);
    assert.ok(out.includes('Where it stands: ' + ('(voice inbox task 7] ' + 'r'.repeat(400)).slice(0, 240) + '\n'), out);
    assert.ok(!out.includes('r'.repeat(241)), 'recap cut at 240');
    assert.ok(out.includes('"No recap" (vi-aaaa00000002).\n') && !out.includes('No recap" (vi-aaaa00000002). Where'), 'no recap, no Where it stands');
    assert.ok(out.includes('sqlite3 "C:/x/ledger.sqlite" "SELECT created_at, request_text, result_summary FROM tasks WHERE conversation_id = \'<id>\' ORDER BY created_at ASC"'), out);
    assert.ok(out.endsWith('\n\n'));
  });

  it('5: buildBrainExcerpt shows what the whole brain covers', () => {
    const empties = Array.from({ length: 5 }, (_, i) => '## Absorbed from topic ' + i + '\n\n(No topic brain existed for the absorbed topic.)\n').join('\n');
    const filler = Array.from({ length: 30 }, (_, i) => '- plain line ' + i + ' ' + 'y'.repeat(80)).join('\n');
    const brain = '# Brain\n\n## Absorbed from empty\n\n' + empties + '\n## Real section\n' + filler + '\n\n### Deep heading\n- **City bikes**: bike-lane reform enacted\n';
    assert.ok(brain.length - brain.indexOf('- **City bikes**') < 200 && brain.length > 3000);
    const path = 'C:\\Users\\x\\.pa\\topic-brains\\0_70\\BRAIN.md';
    const out = buildBrainExcerpt(brain, path);
    assert.ok(out.includes('\n- City bikes\n'), out);
    assert.ok(out.includes('- Deep heading'), out);
    assert.ok(out.includes('Also covered further down in these notes:'));
    assert.ok(out.includes('C:/Users/x/.pa/topic-brains/0_70/BRAIN.md'), 'file path with forward slashes');
    assert.ok(out.includes('(Excerpt only. The full notes are at C:/Users/x/.pa/topic-brains/0_70/BRAIN.md; read them before researching anything listed there.)'));
    assert.ok(!out.includes('Absorbed from'), 'empty sections are gone');
    assert.ok(!/\n{3,}/.test(out), 'no 3+ newline runs');

    const small = '# Small\n\n## Absorbed from none\n\n(No topic brain existed for the absorbed topic.)\n\n## Keep\n' + 'z'.repeat(450) + '\n';
    const smallOut = buildBrainExcerpt(small, path);
    assert.ok(!smallOut.includes('Also covered') && !smallOut.includes('Excerpt only'));
    assert.ok(!smallOut.includes('Absorbed from'));
    assert.equal(smallOut, smallOut.trim());
    assert.ok(smallOut.includes('z'.repeat(450)));
  });

  it('5b: the list stops before 1500 characters with a "(more in the file)" line, duplicates dropped', () => {
    const entries = Array.from({ length: 120 }, (_, i) => '- **Entry number ' + i + ' ' + 'w'.repeat(70) + '**: text').join('\n');
    const brain = '## Head\n' + 'h'.repeat(2100) + '\n' + entries + '\n- **Entry number 0 ' + 'w'.repeat(70) + '**: dup\n';
    const out = buildBrainExcerpt(brain, 'p/BRAIN.md');
    const list = out.slice(out.indexOf('Also covered further down in these notes:'), out.indexOf('(Excerpt only'));
    assert.ok(list.includes('- (more in the file)'));
    assert.ok(list.length < 1500 + 120, 'list length ' + list.length);
    for (const l of list.split('\n')) assert.ok(l.length <= 90, l);
  });
});
