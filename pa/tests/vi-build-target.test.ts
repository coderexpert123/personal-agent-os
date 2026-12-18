// Brief 01 (2026-12-16): voice-inbox test builds must land in a separate
// copy (dist-test) so a lane build never rewrites the live dist/ stamp the
// watchdog restarts on. Runs COPIES of the real voice-inbox build.mjs +
// build-target.mjs in an os.tmpdir() sandbox (real tsc by junction), with a
// pre-existing dist/.build-stamp carrying an old mtime and known content.
// Modelled on build-fail-propagation.test.ts. Every run passes an explicit
// env: PA_FREE_STACK_LANE is deleted unless the case sets it. The sandbox
// wrapper's lock loader no-ops (no pa/dist three levels up), so no @build
// reservation machinery is needed and PA_BUILD_LOCK is never set here.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, copyFileSync, symlinkSync,
  existsSync, readFileSync, rmSync, statSync, utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Compiled to pa/dist/tests — two ups land on pa/, three on the repo root.
const PA_ROOT = join(__dirname, '..', '..');
const REPO_ROOT = join(PA_ROOT, '..');
const VI_SCRIPTS = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts');
const REAL_BUILD = join(VI_SCRIPTS, 'build.mjs');
const REAL_TARGET = join(VI_SCRIPTS, 'build-target.mjs');
const REAL_TYPESCRIPT = join(REPO_ROOT, 'projects', 'voice-inbox', 'node_modules', 'typescript');

const TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022", "module": "Node16", "moduleResolution": "Node16",
    "outDir": "./dist", "rootDir": "./src", "strict": true,
    "esModuleInterop": true, "skipLibCheck": true, "noEmitOnError": true
  },
  "include": ["src/**/*.ts"]
}
`;
const CLEAN_SRC = 'export const ok: number = 1;\n';
const BROKEN_SRC = 'export const ok: number = 1;\nthis is not typescript ((\n';
const OLD_STAMP = '{"builtAt":"2020-01-01T00:00:00.000Z","sha":"oldold1","pkg":"voice-inbox"}\n';
const TEST_COPY_LINE =
  'build: TEST COPY written to dist-test. The live app is unchanged and was not restarted. To put this code live: npm run build -- --live';

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface Sandbox {
  root: string;
  distStampBefore: string;
  distStampMtimeBefore: number;
}

function makeSandbox(srcText: string = CLEAN_SRC): Sandbox {
  const sandbox = mkdtempSync(join(tmpdir(), 'pa-vi-build-target-'));
  mkdirSync(join(sandbox, 'scripts'), { recursive: true });
  mkdirSync(join(sandbox, 'src'), { recursive: true });
  mkdirSync(join(sandbox, 'node_modules'), { recursive: true });
  mkdirSync(join(sandbox, 'dist'), { recursive: true });
  copyFileSync(REAL_BUILD, join(sandbox, 'scripts', 'build.mjs'));
  copyFileSync(REAL_TARGET, join(sandbox, 'scripts', 'build-target.mjs'));
  writeFileSync(join(sandbox, 'tsconfig.json'), TSCONFIG, 'utf8');
  writeFileSync(join(sandbox, 'src', 'index.ts'), srcText, 'utf8');
  symlinkSync(REAL_TYPESCRIPT, join(sandbox, 'node_modules', 'typescript'), 'junction');
  const stampPath = join(sandbox, 'dist', '.build-stamp');
  writeFileSync(stampPath, OLD_STAMP, 'utf8');
  const old = new Date('2020-01-01T00:00:00.000Z');
  utimesSync(stampPath, old, old);
  return {
    root: sandbox,
    distStampBefore: readFileSync(stampPath, 'utf8'),
    distStampMtimeBefore: statSync(stampPath).mtimeMs,
  };
}

function cleanupSandbox(sandbox: Sandbox): void {
  // Remove the junction LINK non-recursively before deleting the folder, so
  // the recursive delete can never descend into the real typescript tree.
  try {
    rmSync(join(sandbox.root, 'node_modules', 'typescript'), { recursive: false, force: true });
  } catch { /* link cleanup is best-effort; the folder delete below still runs */ }
  rmSync(sandbox.root, { recursive: true, force: true });
}

function runWrapper(sandbox: Sandbox, args: string[], lane: boolean): RunResult {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.PA_FREE_STACK_LANE;
  delete env.PA_BUILD_LOCK_HELD;
  if (lane) env.PA_FREE_STACK_LANE = '1';
  const r = spawnSync(process.execPath, ['scripts/build.mjs', ...args], {
    cwd: sandbox.root,
    encoding: 'utf8',
    windowsHide: true,
    env,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function assertDistStampUntouched(s: Sandbox): void {
  const stampPath = join(s.root, 'dist', '.build-stamp');
  assert.equal(readFileSync(stampPath, 'utf8'), s.distStampBefore, 'live dist stamp bytes must be identical');
  assert.equal(statSync(stampPath).mtimeMs, s.distStampMtimeBefore, 'live dist stamp mtime must be identical');
}

function assertStampedIn(s: Sandbox, dirName: string): void {
  const stampPath = join(s.root, dirName, '.build-stamp');
  assert.equal(existsSync(stampPath), true, `${dirName}/.build-stamp must exist`);
  const body = readFileSync(stampPath, 'utf8');
  assert.notEqual(body, OLD_STAMP, `${dirName} stamp must be rewritten`);
  assert.equal(JSON.parse(body).pkg, 'voice-inbox');
  assert.equal(existsSync(join(s.root, dirName, 'index.js')), true, `${dirName}/index.js must be compiled`);
}

function assertNoStampIn(s: Sandbox, dirName: string): void {
  assert.equal(
    existsSync(join(s.root, dirName, '.build-stamp')),
    false,
    `${dirName}/.build-stamp must be absent`,
  );
}

describe('voice-inbox build target (test copy vs live)', () => {
  it('lane env -> dist-test built and stamped, live dist byte- and mtime-identical', () => {
    const s = makeSandbox();
    try {
      const r = runWrapper(s, [], true);
      assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assertStampedIn(s, 'dist-test');
      assertDistStampUntouched(s);
      assert.ok(
        (r.stdout + r.stderr).includes(TEST_COPY_LINE),
        `success must print the TEST COPY line, got stdout:\n${r.stdout}\nstderr:\n${r.stderr}`,
      );
    } finally {
      cleanupSandbox(s);
    }
  });

  it('--test-copy without lane env -> same test-copy behaviour', () => {
    const s = makeSandbox();
    try {
      const r = runWrapper(s, ['--test-copy'], false);
      assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assertStampedIn(s, 'dist-test');
      assertDistStampUntouched(s);
      assert.ok(
        (r.stdout + r.stderr).includes(TEST_COPY_LINE),
        `success must print the TEST COPY line, got stdout:\n${r.stdout}\nstderr:\n${r.stderr}`,
      );
    } finally {
      cleanupSandbox(s);
    }
  });

  it('no env, no flag -> live dist stamped, no test copy', () => {
    const s = makeSandbox();
    try {
      const r = runWrapper(s, [], false);
      assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assertStampedIn(s, 'dist');
      assertNoStampIn(s, 'dist-test');
    } finally {
      cleanupSandbox(s);
    }
  });

  it('lane env + --live -> live dist stamped, no test copy', () => {
    const s = makeSandbox();
    try {
      const r = runWrapper(s, ['--live'], true);
      assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assertStampedIn(s, 'dist');
      assertNoStampIn(s, 'dist-test');
    } finally {
      cleanupSandbox(s);
    }
  });

  it('broken source with lane env -> non-zero exit, both folders untouched', () => {
    const s = makeSandbox(BROKEN_SRC);
    try {
      const r = runWrapper(s, [], true);
      assert.notEqual(r.status, 0, `expected non-zero exit, got ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assertDistStampUntouched(s);
      assertNoStampIn(s, 'dist-test');
      assert.ok(
        (r.stdout + r.stderr).includes('build: FAILED (tsc exit'),
        `stderr must contain the loud FAILED line, got:\n${r.stderr}`,
      );
      assert.ok(
        (r.stdout + r.stderr).includes('dist-test'),
        `FAILED message must name the test-copy folder, got:\n${r.stderr}`,
      );
    } finally {
      cleanupSandbox(s);
    }
  });

  it('both flags together -> non-zero exit, nothing built or stamped', () => {
    const s = makeSandbox();
    try {
      const r = runWrapper(s, ['--live', '--test-copy'], false);
      assert.notEqual(r.status, 0, `expected non-zero exit, got ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assertDistStampUntouched(s);
      assertNoStampIn(s, 'dist-test');
      assert.ok(
        (r.stdout + r.stderr).includes('mutually exclusive'),
        `error must say the flags are mutually exclusive, got:\n${r.stdout}\n${r.stderr}`,
      );
    } finally {
      cleanupSandbox(s);
    }
  });
});
