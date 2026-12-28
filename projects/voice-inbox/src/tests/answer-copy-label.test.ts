/**
 * Copy controls. Under an answer the row starts with Update (when offered),
 * then Copy, both icon-only (vi-0b522969b2aa, 2026-12-25, replacing the visible
 * label of vi-bbe47c8dd244); a ready-to-paste message keeps the label.
 * Source-contract
 * pins (the shell-version-header idiom). APP_JS / SW_JS env vars point the
 * reader at different files for the discrimination proof — the saved pre-fix
 * copies in scratch/ must FAIL this suite; the real files pass. Node runs
 * each test file in its own subprocess, so a set env cannot bleed sideways.
 */

import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function src(rel: string, env?: string): string {
  return readFileSync(env ? resolve(PKG_ROOT, env) : join(PKG_ROOT, rel), 'utf8');
}

describe('copy controls: icon-only under an answer, labelled on a ready-to-paste message', () => {
  const app = src('public/app.js', process.env.APP_JS);
  const sw = src('public/sw.js', process.env.SW_JS);

  it('copyAnswerButton takes withText and renders visible Copy / Copied spans', () => {
    assert.ok(app.includes('function copyAnswerButton(text, label, withText) {'),
      'copyAnswerButton signature must carry the withText param');
    assert.ok(app.includes("h('span', { class: 'copy-label' }, 'Copy')"),
      'the labeled control renders a visible Copy span (icon and success states both)');
    assert.ok(app.includes("h('span', { class: 'copy-label' }, 'Copied')"),
      'the success state keeps the label, swapping it to Copied');
    assert.ok(app.includes('function copyAnswerText(text, button, restore, copiedChildren) {'),
      'copyAnswerText accepts the copiedChildren success-state children');
    assert.ok(app.includes("button.replaceChildren(...(copiedChildren || [checkIcon(16, 'currentColor')]));"),
      'the default icon-only success state is unchanged (spread of copiedChildren fallback)');
    assert.ok(app.includes("class: withText ? 'linkish with-icon copy-answer' : 'linkish icon-btn copy-answer',"),
      'the labeled variant drops icon-btn (44px lone-glyph centering) for the existing with-icon layout');
  });

  it('under an answer Update comes first, then Copy, both icon-only', () => {
    const first = app.indexOf('const turnActs = updateBtn ? [updateBtn] : [];');
    const copy = app.indexOf("turnActs.push(copyAnswerButton(task.result_summary, 'Copy this answer'));");
    const save = app.indexOf('if (saveNote) turnActs.push(saveNote);');
    assert.ok(first > 0 && copy > first && save > copy, 'the row runs Update, Copy, then the rest');
    assert.ok(!app.includes("h('span', {}, 'Update')"), 'Update carries no word');
    assert.ok(app.includes('nodes.push(copyAnswerButton(block.code, \'Copy this code\'));'),
      'the code-block copy control keeps its icon-only call (no third arg)');
  });

  it('shell version parity with exactly one changelog line for this bump', () => {
    const v = /^const SHELL_VERSION = 'v(\d+)';$/m.exec(app);
    const c = /^const SHELL_CACHE = 'voice-inbox-shell-v(\d+)';$/m.exec(sw);
    assert.ok(v && c, 'SHELL_VERSION / SHELL_CACHE lines resolve');
    assert.equal(v![1], c![1], 'app.js and sw.js versions must match');
    assert.equal((sw.match(new RegExp(`^// v${v![1]}:`, 'gm')) || []).length, 1,
      'exactly one changelog line for the current shell version');
  });
});
