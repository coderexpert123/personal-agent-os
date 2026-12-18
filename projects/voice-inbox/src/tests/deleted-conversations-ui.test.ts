/**
 * Delete in the PWA (2026-12-16, shell v341): real app.js slices. One tap
 * deletes with Undo; only unfinished work asks first; a failure says so.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'app.js'), 'utf8');
function slice(name: string): string {
  const m = new RegExp(`^(async )?function ${name}\\(`, 'm').exec(app);
  assert.ok(m, name);
  const end = app.indexOf('\n}', m.index);
  return app.slice(m.index, end + 2);
}

type Conv = { conversation_id: string; status: string; orchestration_active?: boolean; pending_input_count?: number };
const conv = (id: string, over: Partial<Conv> = {}): Conv => ({ conversation_id: id, status: 'viewed', ...over });

function harness(state: Record<string, unknown>, fail: (path: string) => number | null = () => null) {
  const log: string[] = [];
  let undo: (() => unknown) | null = null;
  const env: Record<string, unknown> = {
    state,
    isSplitViewport: () => false,
    history: { back: () => { log.push('back'); state.view = 'list'; } },
    renderView: () => {},
    renderListBody: () => log.push('render'),
    renderArchiveBody: () => log.push('render-archive'),
    closeConversationNotifications: (c: Conv) => log.push('tray:' + c.conversation_id),
    api: async (path: string, opts: { body: string }) => {
      log.push(path + ' ' + opts.body);
      const status = fail(path);
      if (status !== null) throw Object.assign(new Error('x'), { status });
      return { ok: true };
    },
    showNotice: (t: string) => log.push('notice:' + t),
    showUndoNotice: (t: string, fn: () => unknown) => { log.push('undo:' + t); undo = fn; },
    refreshConversations: async () => { log.push('refresh'); },
    fetchTodos: async () => {},
    submitArchiveSearch: (q: string) => log.push('archive-reload:' + q),
  };
  const fns = new Function(...Object.keys(env), [
    'deleteStopsWork', 'dropLocalConversations', 'refreshAfterDelete', 'postConversationsDeleted', 'doDeleteConversations', 'undoDelete',
  ].map(slice).join('\n') + '\nreturn { deleteStopsWork, doDeleteConversations };')(...Object.values(env)) as {
    deleteStopsWork: (c: Conv) => boolean; doDeleteConversations: (c: Conv[]) => Promise<void>;
  };
  return { fns, log, undo: () => undo };
}

describe('delete a conversation — the app (DU)', () => {
  it('DU1: the rows go before the server answers, the open conversation is left, and Undo posts the restore', async () => {
    const state: Record<string, unknown> = { view: 'conversation', conversationId: 'a', conversations: [conv('a'), conv('b')], archive: null, selected: null };
    const t = harness(state);
    await t.fns.doDeleteConversations([conv('a')]);
    assert.deepEqual(state.conversations, [conv('b')]);
    assert.deepEqual(t.log, ['back', 'tray:a', 'render', '/conversations/a/delete {"deleted":true}', 'undo:Conversation deleted', 'refresh']);
    t.log.length = 0;
    await t.undo()!();
    assert.deepEqual(t.log, ['/conversations/a/delete {"deleted":false}', 'notice:Conversation is back', 'refresh']);
  });

  it('DU2: a partial failure keeps Undo for what went, names the rest, and reloads the archive', async () => {
    const state: Record<string, unknown> = {
      view: 'archive', conversationId: null, conversations: [], selected: new Set(['a', 'b']),
      archive: { rows: [conv('a'), conv('b'), conv('c')], total: 9, q: 'x' },
    };
    const t = harness(state, (p) => (p.includes('/b/') ? 500 : null));
    await t.fns.doDeleteConversations([conv('a'), conv('b')]);
    assert.equal(state.selected, null);
    assert.equal((state.archive as { total: number }).total, 7);
    assert.ok(t.log.includes('undo:Conversation deleted'));
    assert.ok(t.log.includes('notice:Deleted 1 of 2. The rest could not be deleted.'));
    assert.ok(t.log.includes('archive-reload:x'));
  });

  it('DU3: only a conversation with something to stop asks first', () => {
    const { deleteStopsWork } = harness({}).fns;
    for (const c of [conv('a', { status: 'running' }), conv('a', { status: 'recorded' }), conv('a', { status: 'scheduled' }),
      conv('a', { orchestration_active: true }), conv('a', { pending_input_count: 1 })]) assert.equal(deleteStopsWork(c), true);
    for (const s of ['viewed', 'ready', 'failed', 'cancelled', 'concluded', 'waiting']) assert.equal(deleteStopsWork(conv('a', { status: s })), false, s);
  });

  it('DU4: both conversation menus end with Delete, and the selection bar offers it', () => {
    for (const name of ['openRowActionsSheet', 'openConversationActionsSheet']) {
      assert.match(slice(name), /rows\.push\(deleteMenuRow\(conv\)\);\n\s*(scrimEl|sheetEl) =/);
    }
    assert.match(slice('bulkBar'), /'Delete selected', \(\) => deleteConversations\(chosenRows\)/);
  });
});
