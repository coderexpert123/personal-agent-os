// The CLI-neutral privacy read (operator, 2026-12-16): one piece goes to the assistant's own picker.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFailureClass, readPiece, readPieceCommand } from '../src/lib/flow/read-piece.js';
import type { PaConfig, RunOptions } from '../src/types.js';

const ok = (output: string) => ({ success: true, output, exitCode: 0 });
const bad = (error: string) => ({ success: false, output: 'quoted private text', error, exitCode: 1 });

const loadConfigFn = async () => ({ workers: [{ name: 'w1', command: 'true', args: [], rate_limit_patterns: [] }] }) as unknown as PaConfig;

describe('flow read-piece', () => {
  it('names the CLI that answered and keeps the answer on one line', async () => {
    const r = await readPiece('p', { loadConfigFn, runFn: async () => ({ result: ok('VIOLATION: a\nsecond line'), worker: 'w1' }) });
    assert.equal(r.line, 'FLOW READ-PIECE OK worker=w1 answer="VIOLATION: a\\nsecond line"');
    assert.equal(r.code, 0);
  });
  it('pins no CLI and gives every piece its own resource', async () => {
    const seen: RunOptions[] = [];
    const runFn = async (_p: string, o: RunOptions) => { seen.push(o); return { result: ok('CLEAN'), worker: 'w1' }; };
    await readPiece('p', { loadConfigFn, runFn });
    await readPiece('p', { loadConfigFn, runFn });
    assert.notEqual(seen[0].resource, seen[1].resource);
    for (const o of seen) { assert.equal(o.preferredWorker, undefined); assert.equal(o.noFallback, undefined); assert.equal(o.candidateOrder, undefined); }
  });
  it('a failed piece prints a class, never the error or the output', async () => {
    const r = await readPiece('p', { loadConfigFn, runFn: async () => ({ result: bad('boom: quoted private text'), worker: 'w1' }) });
    assert.equal(r.line, 'FLOW READ-PIECE FAILED class=exit-error');
    assert.equal(r.code, 1);
  });
  it('failure classes', () => {
    assert.equal(readFailureClass('No workers available'), 'quota');
    assert.equal(readFailureClass('API Error: 429 Insufficient balance'), 'quota');
    assert.equal(readFailureClass('Killed: exceeded max timeout of 150s'), 'timeout');
    assert.equal(readFailureClass('Not logged in'), 'sign-in');
    assert.equal(readFailureClass(undefined), 'exit-error');
  });
  it('the command is a JSON argv ending in the prompt-file option', () => {
    assert.deepEqual(JSON.parse(readPieceCommand({})).slice(-3), ['flow', 'read-piece', '--prompt-file']);
    assert.equal(readPieceCommand({ PA_FLOW_READ_CMD: '["reader"]' }), '["reader"]');
  });
});
