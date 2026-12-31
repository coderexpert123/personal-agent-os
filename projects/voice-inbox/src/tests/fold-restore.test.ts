/**
 * Coming back to a conversation is a new open (2026-12-31): the fold is judged
 * again from the current view stamp, over the real grouping step. The first open
 * reads only the latest turns, and that window can start inside a combined turn,
 * which the full list then files under another member's id.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFn(name: string): string {
  const rest = APP_SRC.slice(APP_SRC.indexOf(`function ${name}(`));
  const m = /\n}\n/.exec(rest);
  assert.ok(m, `${name} not found in public/app.js`);
  return rest.slice(0, m.index + 3);
}

type Turn = Record<string, any>;
type Holder = { ids: string[] | null; keep?: string };

const REAL = ['isTerminal', 'newestCompletion', 'newestTurnMarker', 'answeredOnItsOwn', 'pickTurnAnchor', 'groupCombinedTurns', 'conversationTurns'];

/** One render of the conversation, through the real grouping and the real fold. */
function render(tasks: Turn[], stamp: string, holder: Holder, omitted = 0) {
  const folded: string[] = [];
  const open: string[] = [];
  const run = new Function(
    'isWaitingTask', 'newestAnsweredRequest', 'turnHasAnswer', 'earlierRecapSection', 'renderTurnContent', 'isPendingFollowup',
    /const TERMINAL_STATES = [^;]+;/.exec(APP_SRC)![0] + REAL.map(sliceFn).join('\n') + '\n; return (c) => conversationTurns(groupCombinedTurns(c));',
  )(
    () => false, () => null, () => true,
    (ts: Turn[]) => { folded.push(...ts.map((t) => t.task_id)); return {}; },
    (t: Turn) => { open.push(t.task_id); return []; },
    () => false,
  ) as (conv: Turn) => unknown;
  run({ tasks: structuredClone(tasks), omitted_count: omitted, fold_viewed_at: stamp, fold_open: holder });
  return { folded, open };
}

const DAY1 = '2026-01-01T00:00:00Z';
const DAY2 = '2026-01-02T00:00:00Z';
const DAY3 = '2026-01-03T00:00:00Z';
const DAY4 = '2026-01-04T00:00:00Z';

/** t13, t14 and t15 were answered together; t13 carries the answer. */
function turn(i: number, at = DAY1): Turn {
  const id = `t${i}`;
  const grouped = i >= 13 && i <= 15;
  return {
    task_id: id, state: 'done', created_at: new Date(Date.parse(DAY1) - (100 - i) * 60_000).toISOString(), updated_at: at,
    events: [
      ...(grouped ? [{ event_id: i, kind: 'task.progress', ts: at, payload: { turn_group: 'g1' } }] : []),
      { event_id: 100 + i, kind: 'task.completed', ts: at, payload: grouped && i !== 13 ? { answered_in: 't13' } : {} },
    ],
  };
}
const turns = (n: number) => Array.from({ length: n }, (_, i) => turn(i + 1));

describe('coming back to a conversation folds what was already read', () => {
  it('a first window that starts inside a combined turn leaves nothing older open on return', () => {
    const all = turns(20);
    const first: Holder = { ids: null };
    assert.deepEqual(render(all.slice(-6), DAY2, first, 14).open, ['t20']);
    assert.deepEqual(render(all, DAY3, { ids: null }).open, ['t20']);
  });

  it('turns answered during the earlier open fold on return', () => {
    const holder: Holder = { ids: null };
    render(turns(20), DAY2, holder);
    const more = [...turns(20), turn(21, DAY3), turn(22, DAY3)];
    assert.deepEqual(render(more, DAY2, holder).open, ['t20', 't21', 't22']); // same open: nothing moves
    assert.deepEqual(render(more, DAY4, { ids: null }).open, ['t22']);
  });

  it('a turn answered after the last view stays open on return', () => {
    const all = turns(20).map((t, i) => (i === 17 ? turn(18, DAY4) : t));
    assert.deepEqual(render(all, DAY3, { ids: null }).open, ['t18', 't20']);
  });

  it('the turn being read stays open, whichever of its messages names it', () => {
    const holder: Holder = { ids: null, keep: 't15' };
    const first = render(turns(20), DAY3, holder);
    assert.equal(first.open.length, 2);
    assert.ok(['t13', 't14', 't15'].includes(first.open[0]));
    assert.deepEqual(render(turns(20), DAY3, holder).open, first.open);
  });
});
