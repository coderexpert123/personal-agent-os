import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'fs';
import { join } from 'path';

// SPEC P11 / scenario 10: bus hooks are wired exactly once, through the
// user-level launcher, and so is the checkout guard. The repo's project
// settings carry the other guard hooks; repeating one of these would
// double-fire every event.
import { hookEntriesForCli } from '../src/lib/provision.js';

// Compiled location: pa/dist/tests -> repo root is three levels up.
const REPO = join(__dirname, '..', '..', '..');
const BUS_SCRIPT_RE = /bus-session-start\.py|bus-inject-claude\.py|bus-watch-claude\.py|checkout-guard\.py/;
const EVENTS = ['SessionStart', 'PreToolUse', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'FileChanged'];

describe('bus hook wiring (P11, scenario 10)', () => {
  it('repo project settings carry no bus script', () => {
    const text = readFileSync(join(REPO, '.claude', 'settings.json'), 'utf8');
    const m = text.match(BUS_SCRIPT_RE);
    assert.equal(m, null, `project settings still reference ${m?.[0]}`);
  });

  it('hookEntriesForCli(claude) yields each of the six events exactly once', () => {
    const keys = hookEntriesForCli('claude').map((e) => e.key.replace(/^hooks\./, ''));
    assert.deepEqual([...keys].sort(), [...EVENTS].sort());
  });

  it('every generated command goes through pa-hook.sh', () => {
    for (const e of hookEntriesForCli('claude')) {
      const groups = e.value as Array<{ hooks: Array<{ command: string }> }>;
      for (const g of groups) for (const h of g.hooks) {
        assert.match(h.command, /^sh "\$HOME\/\.claude\/hooks\/pa-hook\.sh" (bus-[a-z-]+|checkout-guard)\.py \w+$/, h.command);
      }
    }
  });
});
