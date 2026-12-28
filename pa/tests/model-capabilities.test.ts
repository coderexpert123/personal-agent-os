// model-capabilities — the runtime capabilities overlay reader (model-capability-SOT
// WP-2, 2026-10-27).
//
// `~/.pa/model-capabilities.json` is the operator-authored per-model REPLACE
// overlay over the shipped seed. readModelCapabilitiesFile is a tolerant SYNC
// reader (missing/corrupt/wrong-version/wrong-shape ⇒ null, never throws,
// fresh read per call).
//
// House style: dynamic-import idiom, temp PA_HOME via createTempPaHome, file
// fixtures written into the temp home — the reader never touches live ~/.pa.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';

const CAP_MODULE_SPEC: string = '../src/lib/model-capabilities.js';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadCapMod(): Promise<any> {
  return await import(CAP_MODULE_SPEC);
}

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(home);
});

function writeCapFile(contents: string): string {
  const p = join(home, 'model-capabilities.json');
  writeFileSync(p, contents, 'utf8');
  return p;
}

const VALID_ENTRY = {
  aliases: [],
  strengths: { reasoning: 0.9 },
  latency: 'fast',
  quotaBurn: 'light',
  cost: { kind: 'flat', basis: 'quota' },
  asOf: '2026-10-27',
};

describe('readModelCapabilitiesFile', () => {
  it('a missing file returns null, never throws', async () => {
    const mod = await loadCapMod();
    assert.equal(mod.readModelCapabilitiesFile(), null, 'absent overlay ⇒ fail-open null');
  });

  it('corrupt JSON returns null, never throws', async () => {
    const mod = await loadCapMod();
    writeCapFile('{not json at all');
    assert.equal(mod.readModelCapabilitiesFile(), null);
  });

  it('wrong version returns null', async () => {
    const mod = await loadCapMod();
    writeCapFile(JSON.stringify({ version: 2, models: {} }));
    assert.equal(mod.readModelCapabilitiesFile(), null);
  });

  it('wrong shape (models not an object) returns null', async () => {
    const mod = await loadCapMod();
    writeCapFile(JSON.stringify({ version: 1, models: ['not-an-object'] }));
    assert.equal(mod.readModelCapabilitiesFile(), null);
  });

  it('a valid file returns the parsed models map', async () => {
    const mod = await loadCapMod();
    writeCapFile(JSON.stringify({ version: 1, models: { 'glm-5.3': VALID_ENTRY } }));
    const file = mod.readModelCapabilitiesFile();
    assert.ok(file, 'valid file parses');
    assert.equal(file.version, 1);
    assert.equal(file.models['glm-5.3'].strengths.reasoning, 0.9);
  });

  it('a fresh read per call sees edits without a rebuild (the operator-edit contract)', async () => {
    const mod = await loadCapMod();
    writeCapFile(JSON.stringify({ version: 1, models: { 'glm-5.3': VALID_ENTRY } }));
    assert.equal(mod.readModelCapabilitiesFile().models['glm-5.3'].strengths.reasoning, 0.9);
    writeCapFile(JSON.stringify({ version: 1, models: { 'glm-5.3': { ...VALID_ENTRY, strengths: { reasoning: 0.7 } } } }));
    assert.equal(mod.readModelCapabilitiesFile().models['glm-5.3'].strengths.reasoning, 0.7,
      'second call re-reads the file — data edit takes effect with no code change');
  });
});
