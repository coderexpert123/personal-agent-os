/** A stand-in helper must not outlive the test process that started it (AI-606). */
import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const HANG = 'setInterval(() => {}, 1000); process.stdout.write("up\\n");';

describe('test fixtures', () => {
  it('a looping stand-in exits by itself once its test process is gone', async () => {
    const owner = spawn(process.execPath, ['-e', HANG], { stdio: 'ignore' });
    const fixture = spawn(process.execPath, ['-e', HANG], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PA_TEST_OWNER_PID: String(owner.pid) },
    });
    try {
      await new Promise((resolve) => fixture.stdout!.once('data', resolve));
      const exited = new Promise<boolean>((resolve) => fixture.once('exit', () => resolve(true)));
      owner.kill('SIGKILL'); // the run is cut off: no teardown runs
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 10_000); });
      const gone = await Promise.race([exited, timedOut]);
      clearTimeout(timer);
      assert.equal(gone, true, 'the stand-in was still running 10 s after its owner was killed');
    } finally {
      owner.kill('SIGKILL');
      fixture.kill('SIGKILL');
    }
  });
});
