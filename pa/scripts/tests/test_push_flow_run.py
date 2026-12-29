"""Unit tests for pa/scripts/push-flow-run.mjs (pdur wave WP-A 2026-11-23; rebuilt for the
machine-branch / merge-branch release flow, branch-merge-flow WP-16, 2026-12-05).

The deterministic nightly runner: per-run journal (tmp+rename + heartbeat), commit pinned by sha,
explicit child environment, process-level single-flight, the release steps of build-spec 2.8 and the
DEGENERATE release (today's gated push minus the judge). The fix loop and the real flow verbs are
covered end to end by pa/tests/flow-e4-nightly-fix.e2e.test.ts and flow-e5-supervision.e2e.test.ts;
this file covers the power step (battery and AC), the degenerate release (M pushed to origin main,
no ledger, lock or status write), precheck outcomes and the shared steps.

HERMETIC: a throwaway working repo + local BARE origin (no network); the pa /
gate / gh / notify / npm children are recording python shims injected through
the PA_PUSH_FLOW_* seams (shim dir on the pinned PATH); journal dir, worktree
root, env pin, single-flight lock and PA_HOME are all temp. The real push, the
real ~/.pa, the wt checkout and the real `pa run push` are NEVER touched.

Run: python -m unittest discover -s pa/scripts/tests -p "test_push_flow_run.py" -v
"""
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]
# PUSH_FLOW_SCRIPT_UNDER_TEST redirects the suite at a mutated SCRATCH copy of
# the runner (can-fail proofs); never set it in real runs.
_SCRIPT = Path(os.environ.get('PUSH_FLOW_SCRIPT_UNDER_TEST') or
               (_REPO_ROOT / 'pa' / 'scripts' / 'push-flow-run.mjs'))
_NODE = shutil.which('node') or 'node'
_PY = sys.executable
_IS_WIN = os.name == 'nt'

SKIP_LINE = 'single-flight: run already active (pid {pid})'

# ---- shim sources -------------------------------------------------------

_COMMON = r'''
import json, os, pathlib, subprocess, sys, time
SHIM_DIR = pathlib.Path(os.environ['SHIM_DIR'])
CFG = json.loads((SHIM_DIR / 'cfg.json').read_text(encoding='utf-8'))
def record(tool, **kw):
    rec = {'tool': tool, 'argv': sys.argv[1:], 'cwd': os.getcwd(), 't': time.time()}
    rec.update(kw)
    with (SHIM_DIR / 'calls.jsonl').open('a', encoding='utf-8') as f:
        f.write(json.dumps(rec) + '\n')
def bump(name):
    p = SHIM_DIR / ('count-' + name + '.txt')
    n = int(p.read_text()) if p.exists() else 0
    p.write_text(str(n + 1))
    return n  # zero-based index of THIS call
def emit(text):
    if text:
        sys.stdout.write(text if text.endswith('\n') else text + '\n')
        sys.stdout.flush()
'''

_PA_SHIM = _COMMON + r'''
a = sys.argv[1:]
if a[:3] == ['flow', 'config', '--json']:
    record('pa-flow-config')
    emit(json.dumps(CFG['config']))
    sys.exit(0)
if a[:2] == ['flow', 'lock']:
    record('pa-flow-lock', verb=a[2] if len(a) > 2 else '')
    if a[2:3] == ['acquire'] and CFG.get('lock_exit'):
        emit('FLOW LOCK BUSY holder=other pid=1')
        sys.exit(9)
    emit('FLOW LOCK OK')
    sys.exit(0)
if a[:2] == ['flow', 'status']:
    record('pa-flow-status', phase=a[a.index('--phase') + 1] if '--phase' in a else '')
    emit('FLOW STATUS SET machine=mac phase=x')
    sys.exit(0)
if a[:2] == ['flow', 'privacy-check']:
    record('pa-flow-privacy')
    seq = CFG.get('privacy_lines')  # one [line, exit] per read; the last one repeats
    if seq:
        line, code = seq[min(bump('privacy'), len(seq) - 1)]
        emit(line)
        sys.exit(code)
    emit(CFG.get('privacy_line', 'FLOW PRIVACY CLEAN commits=1'))
    sys.exit(CFG.get('privacy_exit', 0))
if a[:2] == ['flow', 'promote']:
    record('pa-flow-promote', to=a[a.index('--to') + 1], expect=a[a.index('--expect') + 1])
    to = a[a.index('--to') + 1]
    if CFG.get('promote_refuses'):
        if CFG.get('promote_lands'):
            subprocess.run(['git', 'push', 'public', to + ':refs/heads/main'], check=True, capture_output=True)
        emit('FLOW PROMOTE REFUSED reason=' + CFG['promote_refuses'])
        sys.exit(4)
    subprocess.run(['git', 'push', 'public', to + ':refs/heads/main'], check=True, capture_output=True)
    emit('FLOW PROMOTE PROMOTED release=%s..%s' % (a[a.index('--expect') + 1][:12], to[:12]))
    sys.exit(0)
if a[:2] == ['flow', 'share']:
    record('pa-flow-share')
    line = CFG.get('share_line', 'FLOW SHARE NOTHING-NEW merge=x')
    if CFG.get('share_publishes'):
        subprocess.run(['git', 'push', 'public', CFG['share_publishes'] + ':refs/heads/merge'], check=True, capture_output=True)
    emit(line)
    sys.exit(CFG.get('share_exit', 0))
if a[:2] == ['run', 'release-fix']:
    n = bump('fixer')
    record('pa-release-fix', failure=pathlib.Path(a[a.index('--failure') + 1]).read_text(encoding='utf-8'))
    if CFG.get('fixer'):
        (pathlib.Path(a[a.index('--worktree') + 1]) / ('repair-%d.txt' % n)).write_text('repair %d\n' % n)
        emit('FIX DONE')
    else:
        emit('FIX GAVE-UP not in this test')
    sys.exit(0)
if a[:2] == ['run', 'release-fix-verify']:
    seq = CFG.get('verdicts', ['FIX VERDICT: ACCEPT'])
    n = bump('verify')
    record('pa-release-fix-verify')
    emit(seq[min(n, len(seq) - 1)])
    sys.exit(0)
if a[:2] == ['flow', 'handover']:
    # The private repo's view: a branch that exists only moves forward.
    branch, commit = a[a.index('--branch') + 1], a[a.index('--commit') + 1]
    record('pa-flow-handover', branch=branch)
    store = SHIM_DIR / 'fix-branches.json'
    seen = json.loads(store.read_text()) if store.exists() else {}
    if branch in seen and subprocess.run(['git', 'merge-base', '--is-ancestor', seen[branch], commit]).returncode != 0:
        emit('FLOW HANDOVER DIVERGED')
        sys.exit(5)
    seen[branch] = commit
    store.write_text(json.dumps(seen))
    (SHIM_DIR / 'candidate.txt').write_text(commit)
    emit('APPROVAL: approval/mac/20261205T230000Z\nFLOW HANDOVER OK')
    sys.exit(0)
if a[:2] == ['flow', 'publish']:
    record('pa-flow-publish')
    subprocess.run(['git', 'push', 'public', (SHIM_DIR / 'candidate.txt').read_text() + ':refs/heads/merge'], check=True, capture_output=True)
    emit('FLOW PUBLISH PUBLISHED approval=approval/mac/20261205T230000Z')
    sys.exit(0)
if a[:3] == ['update', '--from', 'merge'] and '--abort' in a:
    record('pa-share-abort', worktree=a[a.index('--abort') + 1])
    emit('UPDATE FROM merge ABORTED')
    sys.exit(0)
if a[:3] == ['update', '--from', 'merge']:
    record('pa-share-sync', dry='--dry-run' in a)
    if '--dry-run' in a:
        subprocess.run(['git', 'fetch', 'public', '+refs/heads/merge:refs/remotes/public/merge'], check=True, capture_output=True)
        for l in CFG.get('share_plan', []):
            emit(l)
        emit('SYNC-IN DRY tip=x')
    else:
        for l in CFG.get('share_sync', ['UPDATE FROM merge DONE']):
            emit(l)
        sys.exit(CFG.get('share_sync_exit', 0))
    sys.exit(0)
if a[:2] == ['update', '--from']:
    record('pa-update-from', which=a[2] if len(a) > 2 else '')
    emit(CFG.get('pullback_line', 'UPDATE FROM release DONE'))
    sys.exit(0)
record('pa-other')
sys.exit(0)
'''

_GATE_SHIM = _COMMON + r'''
n = bump('gate')
wt = sys.argv[sys.argv.index('--worktree') + 1] if '--worktree' in sys.argv else ''
head = ''
try:
    head = subprocess.run(['git', '-C', wt, 'rev-parse', 'HEAD'], capture_output=True,
                          text=True).stdout.strip()
except Exception:
    pass
dirty = ''
try:
    dirty = subprocess.run(['git', '-C', wt, 'status', '--porcelain', '--untracked-files=no'],
                           capture_output=True, text=True).stdout.strip()
except Exception:
    pass
record('gate', wt=wt, wt_head=head, wt_dirty=dirty, cwd_is_wt=(os.path.normcase(os.path.realpath(os.getcwd()))
      == os.path.normcase(os.path.realpath(wt))) if wt else False,
      env={k: os.environ.get(k) for k in ('PATH', 'Path', 'APPDATA', 'USERPROFILE', 'TEMP', 'PA_PYTHON', 'PA_GATE_FULL', 'PA_GATE_SHA', 'PA_GATE_BASE')})
barrier = CFG.get('gate_barrier')
if barrier:
    (SHIM_DIR / 'gate-started').write_text('1')
    deadline = time.time() + 90
    while not pathlib.Path(barrier).exists() and time.time() < deadline:
        time.sleep(0.1)
swap = CFG.get('gate_swap_to')
if swap:
    subprocess.run(['git', '-C', wt, 'checkout', '--detach', swap], capture_output=True)
seq = CFG.get('gate', [{'exit': 0, 'out': 'GATE_EXIT=0'}])
c = seq[min(n, len(seq) - 1)]
emit(c.get('out', ''))
sys.exit(c.get('exit', 0))
'''

_NOTIFY_SHIM = _COMMON + r'''
body = None
if '--body-file' in sys.argv:
    try:
        body = pathlib.Path(sys.argv[sys.argv.index('--body-file') + 1]).read_text(encoding='utf-8')
    except Exception as e:
        body = 'ERR ' + str(e)
record('notify', body=body)
sys.exit(0)
'''

_NPM_SHIM = _COMMON + r'''
a = sys.argv[1:]
if a[:1] == ['--version']:
    record('npm-version')
    if CFG.get('npm_version_fail'):
        sys.exit(1)
    emit('10.0.0')
    sys.exit(0)
if a[:1] == ['ci']:
    n = bump('npmci')
    record('npm-ci')
    if n < CFG.get('npm_ci_fail', 0):
        sys.stderr.write('npm ERR! simulated install failure\n')
        sys.exit(1)
    pathlib.Path('node_modules').mkdir(exist_ok=True)
    sys.exit(0)
record('npm-other')
sys.exit(CFG.get('npm_build_exit', 0))
'''

_GH_SHIM = _COMMON + r'''
a = sys.argv[1:]
if a[:1] == ['--version']:
    record('gh-version')
    emit('gh version 2.0.0')
    sys.exit(0)
if a[:2] == ['auth', 'status']:
    record('gh-auth', argv=a)
    sys.exit(CFG.get('gh_auth_exit', 0))
if CFG.get('gh_fail'):
    record('gh-fail')
    sys.stderr.write('gh: simulated failure\n')
    sys.exit(1)
if a[:2] == ['run', 'list']:
    record('gh-list', argv=a)
    if bump('gh-list') < CFG.get('gh_pending_polls', 0):
        emit(json.dumps([{'name': 'CI', 'status': 'in_progress', 'conclusion': '', 'databaseId': 777}]))
        sys.exit(0)
    if CFG.get('gh_runs'):  # one answer per rerun that was asked for
        done = SHIM_DIR / 'count-gh-rerun.txt'
        n = int(done.read_text()) if done.exists() else 0
        emit(json.dumps(CFG['gh_runs'][min(n, len(CFG['gh_runs']) - 1)]))
        sys.exit(0)
    emit(json.dumps(CFG.get('gh_list', [{'name': 'CI', 'status': 'completed', 'conclusion': 'success',
                                         'databaseId': 777}])))
    sys.exit(0)
if a[:1] == ['api']:
    record('gh-api')
    emit(CFG.get('gh_annotations', ''))
    sys.exit(0)
if a[:2] == ['run', 'rerun']:
    bump('gh-rerun')
    record('gh-rerun', argv=a)
    sys.exit(0)
if a[:2] == ['run', 'view'] and '--log-failed' in a:
    record('gh-log', argv=a)
    if not CFG.get('gh_log_file'):
        sys.exit(1)
    sys.stdout.buffer.write(pathlib.Path(CFG['gh_log_file']).read_bytes())
    sys.exit(0)
if a[:2] == ['run', 'view']:
    record('gh-view')
    run_id = a[2] if len(a) > 2 else '777'
    views = CFG.get('gh_views', {})
    emit(json.dumps(views.get(run_id, CFG.get('gh_view', {'jobs': []}))))
    sys.exit(0)
record('gh-other')
sys.exit(0)
'''

# A python wrapper: the flow runs `<python_bin> scan_verdict.py ...` and `<python_bin> --version`.
_PY_WRAPPER = _COMMON + r'''
a = sys.argv[1:]
if a and a[0].endswith('scan_verdict.py'):
    record('scan-verdict', argv=a)
    emit(CFG.get('scan_out', 'SCAN CLEAN'))
    sys.exit(CFG.get('scan_exit', 0))
print('Python 3.12.0')
sys.exit(0)
'''


class FlowCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='push-flow-test-'))
        self.repo = self.tmp / 'repo'
        self.origin = self.tmp / 'origin'
        self.pa_home = self.tmp / 'pa-home'
        self.jdir = self.tmp / 'journals'
        self.wt_root = self.tmp / 'wt'
        self.shim = self.tmp / 'shims'
        self.lock = self.tmp / 'single-flight.lock'
        self.pin = self.tmp / 'env-pin.json'
        self.shim.mkdir()
        self.pa_home.mkdir()
        self._procs = []
        self._write_shims()
        self.cfg()
        self._init_repos()
        self.set_config()

    def tearDown(self):
        for p in self._procs:
            try:
                if p.poll() is None:
                    subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'],
                                   capture_output=True) if _IS_WIN else p.kill()
            except Exception:
                pass
        time.sleep(0.2)
        self._rm_tree(self.tmp)

    # ---- fixture -------------------------------------------------------
    @staticmethod
    def _rm_tree(path: Path):
        def _chmod_retry(func, p, _exc):
            os.chmod(p, 0o700)
            func(p)
        if path.exists():
            shutil.rmtree(path, onerror=_chmod_retry)

    def _git(self, *args, cwd=None):
        res = subprocess.run(['git', '-C', str(cwd or self.repo), *args],
                             capture_output=True, text=True)
        if res.returncode != 0:
            self.fail(f'git {" ".join(args)} failed: {res.stderr}')
        return res.stdout.strip()

    def _commit(self, name, text, cwd=None):
        p = Path(cwd or self.repo) / name
        p.write_text(text, encoding='utf-8')
        self._git('add', '-A', cwd=cwd)
        self._git('commit', '-m', text, '--no-gpg-sign', cwd=cwd)
        return self._git('rev-parse', 'HEAD', cwd=cwd)

    def _init_repos(self, synced=False):
        self.origin.mkdir()
        self._git('init', '-b', 'main', '--bare', cwd=self.origin)
        self.repo.mkdir()
        self._git('init', '-b', 'main')
        self._git('config', 'user.email', 'flow-test@example.invalid')
        self._git('config', 'user.name', 'flow-test')
        (self.repo / 'pa').mkdir()
        (self.repo / 'projects' / 'voice-inbox').mkdir(parents=True)
        (self.repo / 'pa' / 'package-lock.json').write_text('{"a":1}\n')
        (self.repo / 'projects' / 'voice-inbox' / 'package-lock.json').write_text('{"b":1}\n')
        self._git('add', '-A')
        self._git('commit', '-m', 'one', '--no-gpg-sign')
        self._git('remote', 'add', 'origin', str(self.origin))
        self._git('push', 'origin', 'main')
        self.sha0 = self._git('rev-parse', 'HEAD')
        self.sha1 = self._commit('f.txt', 'two')
        if synced:
            self._git('push', 'origin', 'main')

    def _write_shims(self):
        for name, src in (('pa_shim', _PA_SHIM), ('gate_shim', _GATE_SHIM),
                          ('notify_shim', _NOTIFY_SHIM), ('npm_shim', _NPM_SHIM),
                          ('gh_shim', _GH_SHIM)):
            (self.shim / f'{name}.py').write_text(src, encoding='utf-8')
        (self.shim / 'flowpy_shim.py').write_text(_PY_WRAPPER, encoding='utf-8')
        (self.shim / 'flowpy.cmd').write_text(
            f'@echo off\r\n"{_PY}" -X utf8 "%~dp0flowpy_shim.py" %*\r\n', encoding='ascii')
        fp = self.shim / 'flowpy'
        fp.write_text(f'#!/bin/sh\nexec "{_PY}" -X utf8 "$(dirname "$0")/flowpy_shim.py" "$@"\n')
        try:
            fp.chmod(0o755)
        except OSError:
            pass
        for tool in ('npm', 'gh'):
            (self.shim / f'{tool}.cmd').write_text(
                f'@echo off\r\n"{_PY}" -X utf8 "%~dp0{tool}_shim.py" %*\r\n', encoding='ascii')
            sh = self.shim / tool
            sh.write_text(f'#!/bin/sh\nexec "{_PY}" -X utf8 "$(dirname "$0")/{tool}_shim.py" "$@"\n')
            try:
                sh.chmod(0o755)
            except OSError:
                pass
        # The flow prepends dirname(process.execPath) - the REAL path of node (a symlinked
        # Homebrew/toolcache node resolves into its Cellar) - ahead of the pin unless that
        # dir is already on the pin PATH, where a real npm would shadow the npm shim.
        dirs = [str(self.shim), str(Path(_PY).parent), str(Path(_NODE).parent),
                str(Path(os.path.realpath(_NODE)).parent)]
        git = shutil.which('git')
        if git:
            dirs.append(str(Path(git).parent))
        pin_path = os.pathsep.join(dirs + [os.environ.get('PATH', '')])
        self.pin.write_text(json.dumps({'PATH': pin_path}), encoding='utf-8')

    def flow_python(self):
        return str(self.shim / ('flowpy.cmd' if _IS_WIN else 'flowpy'))

    def set_config(self, non_degenerate=False, flow=None, refs=None):
        """The answer of the pa shim's `flow config --json`."""
        if non_degenerate:
            r = {'machine': 'mac', 'private_remote': 'private', 'machine_branch': 'mac',
                 'public_remote': 'public', 'merge_branch': 'merge', 'release_branch': 'main'}
        else:
            r = {'machine': 'main', 'private_remote': 'origin', 'machine_branch': 'main',
                 'public_remote': 'origin', 'merge_branch': 'main', 'release_branch': 'main'}
        r.update(refs or {})
        f = {'python_bin': self.flow_python(), 'disk_floor_gb': 0.001, 'public_repo': 'owner/name',
             'public_identity': {'name': 'flow-test', 'email': 'flow-test@example.invalid'}}
        if non_degenerate:
            f['publisher_clone'] = str(self.publisher)
        f.update(flow or {})
        self.cfg(config={'refs': r, 'flow': f, 'degenerate': not non_degenerate,
                         'paHome': str(self.pa_home), 'trunk': str(self.repo)})

    def init_public(self):
        """A bare `public` repo (release branch `main` at sha0, merge branch `merge` at sha1) and a
        publisher clone with the remote `public`; the trunk gets the remote `public`."""
        self.public = self.tmp / 'public'
        self.public.mkdir()
        self._git('init', '-b', 'main', '--bare', cwd=self.public)
        self._git('push', str(self.public), f'{self.sha0}:refs/heads/main', f'{self.sha1}:refs/heads/merge')
        self._git('remote', 'add', 'public', str(self.public))
        self.publisher = self.tmp / 'publisher.git'
        subprocess.run(['git', 'clone', '-q', '--bare', str(self.public), str(self.publisher)], check=True)
        self._git('remote', 'add', 'public', str(self.public), cwd=self.publisher)

    def public_ref(self, branch):
        return subprocess.run(['git', '--git-dir', str(self.public), 'rev-parse', f'refs/heads/{branch}'],
                              capture_output=True, text=True).stdout.strip()

    def cfg(self, **kw):
        base = getattr(self, '_cfg', {})
        base.update(kw)
        self._cfg = base
        (self.shim / 'cfg.json').write_text(json.dumps(base), encoding='utf-8')

    # ---- running -------------------------------------------------------
    def _shim_cmd(self, name):
        return f'"{_PY}" -X utf8 "{self.shim / (name + ".py")}"'

    def _env(self, stripped=False, extra=None):
        seam = {
            'PA_HOME': str(self.pa_home),
            'PA_PUSH_FLOW_REPO': str(self.repo),
            'PA_PUSH_FLOW_JOURNAL_DIR': str(self.jdir),
            'PA_PUSH_FLOW_WT_ROOT': str(self.wt_root),
            'PA_PUSH_FLOW_ENV_PIN': str(self.pin),
            'PA_PUSH_FLOW_SINGLE_FLIGHT': str(self.lock),
            'PA_PUSH_FLOW_NOTIFY_CMD': self._shim_cmd('notify_shim'),
            'PA_PUSH_FLOW_PA_CMD': self._shim_cmd('pa_shim'),
            'PA_PUSH_FLOW_GATE_CMD': self._shim_cmd('gate_shim'),
            'PA_PUSH_FLOW_GH_CMD': self._shim_cmd('gh_shim'),
            'PA_PUSH_FLOW_CAPS': json.dumps({'backoffMs': 50, 'ciPollMs': 100}),
            'PA_PUSH_FLOW_POWER_CMD': f'{_PY} -c "print(\\"Now drawing from \'AC Power\'\\")"',
            'SHIM_DIR': str(self.shim),
            'ORIGIN_DIR': str(self.origin),
        }
        if stripped:
            env = {k: os.environ[k] for k in ('SystemRoot', 'windir', 'ComSpec') if k in os.environ}
            env['PATH'] = os.path.join(os.environ.get('SystemRoot', r'C:\Windows'), 'System32')
        else:
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith('PA_PUSH_FLOW_') and k != 'PA_HOME'}
        env.update(seam)
        if extra:
            env.update(extra)
        return env

    def run_flow(self, args=(), stripped=False, extra=None, timeout=240):
        res = subprocess.run([_NODE, str(_SCRIPT), *args], cwd=str(self.tmp),
                             env=self._env(stripped, extra), capture_output=True,
                             text=True, encoding='utf-8', timeout=timeout)
        return res

    def start_flow(self, args=(), extra=None):
        out = open(self.tmp / f'runner-{len(self._procs)}.out', 'w', encoding='utf-8')
        p = subprocess.Popen([_NODE, str(_SCRIPT), *args], cwd=str(self.tmp),
                             env=self._env(False, extra), stdout=out, stderr=subprocess.STDOUT)
        p._outfile = Path(out.name)
        self._procs.append(p)
        return p

    def out_of(self, p):
        return p._outfile.read_text(encoding='utf-8', errors='replace')

    def calls(self, tool=None):
        f = self.shim / 'calls.jsonl'
        if not f.exists():
            return []
        rows = [json.loads(x) for x in f.read_text(encoding='utf-8').splitlines() if x.strip()]
        return [r for r in rows if tool is None or r['tool'] == tool]

    def journals(self):
        out = []
        if self.jdir.exists():
            for f in sorted(self.jdir.glob('pf-*.json')):
                for _ in range(5):
                    try:
                        out.append(json.loads(f.read_text(encoding='utf-8')))
                        break
                    except (ValueError, FileNotFoundError, PermissionError):
                        # Half read, or being replaced: on Windows the journal can be
                        # briefly absent or refused while the heartbeat rewrites it.
                        time.sleep(0.1)
        return out

    def journal(self):
        js = self.journals()
        for _ in range(10):
            if js:
                break
            time.sleep(0.1)  # seen once on Windows: no journal for a moment during a run
            js = self.journals()
        self.assertEqual(len(js), 1, f'expected exactly one journal, got {len(js)}')
        return js[0]

    def origin_main(self):
        return subprocess.run(['git', '--git-dir', str(self.origin), 'rev-parse', 'main'],
                              capture_output=True, text=True).stdout.strip()

    def seed_journal(self, **over):
        self.jdir.mkdir(parents=True, exist_ok=True)
        doc = {'schemaVersion': 1, 'runId': 'pf-20261123-010101-aaaa', 'status': 'running',
               'pid': self._dead_pid(), 'startedAtMs': int(time.time() * 1000) - 3_600_000,
               'heartbeatAtMs': int(time.time() * 1000) - 3_000_000,
               'pinned': {'targetSha': self.sha1, 'originTipAtStart': self.sha0},
               'rerunUsed': False, 'attempts': {}, 'steps': {}, 'ask': None,
               'artifacts': {'gateLog': None, 'judgeLog': None}, 'lastError': None}
        doc.update(over)
        path = self.jdir / f'{doc["runId"]}.json'
        path.write_text(json.dumps(doc), encoding='utf-8')
        return path

    @staticmethod
    def _dead_pid():
        p = subprocess.Popen([_PY, '-c', 'pass'])
        p.wait()
        return p.pid

    def seed_lock(self, pid, at_ms=None, raw=None):
        self.lock.write_text(raw if raw is not None else
                             json.dumps({'pid': pid, 'atMs': at_ms if at_ms is not None
                                         else int(time.time() * 1000)}), encoding='utf-8')

    def wait_for(self, fn, timeout=60, step=0.1):
        end = time.time() + timeout
        while time.time() < end:
            if fn():
                return True
            time.sleep(step)
        return False

    def kill_tree(self, p):
        if _IS_WIN:
            subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'], capture_output=True)
        else:
            p.kill()
        p.wait(timeout=30)

    def assert_no_notify(self):
        self.assertEqual(self.calls('notify'), [], 'a failure night must never page from the runner')

    def mid_run_kill(self):
        """Run 1 of a kill/resume scenario: block the gate on a barrier, kill the
        runner tree while it waits. Returns the journal path left behind."""
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        p = self.start_flow()
        self.assertTrue(self.wait_for(lambda: (self.shim / 'gate-started').exists(), 120),
                        'gate never started:\n' + self.out_of(p))
        self.kill_tree(p)
        files = list(self.jdir.glob('pf-*.json'))
        self.assertEqual(len(files), 1)
        self.assertTrue(self.lock.exists(), 'a kill leaves the single-flight lock behind (designed)')
        (self.shim / 'gate-started').unlink()
        barrier.write_text('go')   # released for the resumed run
        return files[0]




def _last(res):
    lines = [l for l in res.stdout.splitlines() if l.strip()]
    return lines[-1] if lines else ''


class TestDegenerateRelease(FlowCase):
    """The degenerate ref map: today's gated push minus the judge. M = trunk tip, R = origin/main,
    regex-only privacy, a plain `git push origin M:main`; no ledger, lock or status write."""

    def flow_calls(self):
        return [c for c in self.calls() if c['tool'].startswith('pa-flow-') and c['tool'] != 'pa-flow-config']

    def test_fr01_degenerate_release_pushes_m_to_origin_main_and_writes_no_flow_state(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        self.assertEqual(j['pinned']['targetSha'], self.sha1)
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{self.sha1[:12]} pullback=none')
        self.assertEqual(self.flow_calls(), [])
        self.assertEqual(self.calls('pa-update-from'), [])
        self.assertFalse((self.pa_home / 'flow').exists(), 'no flow state dir (ledger, lock, nights) is created')
        gate = self.calls('gate')
        self.assertEqual(len(gate), 1)
        self.assertTrue(gate[0]['cwd_is_wt'])
        self.assertEqual(gate[0]['wt_head'], self.sha1)
        self.assertEqual(gate[0]['env']['PA_PYTHON'], self.flow_python())
        self.assertEqual(gate[0]['env']['PA_GATE_SHA'], self.sha1)
        sv = self.calls('scan-verdict')
        self.assertEqual(len(sv), 1)
        self.assertIn('--regex-only', sv[0]['argv'])
        self.assertEqual(sv[0]['argv'][sv[0]['argv'].index('--commit') + 1], self.sha1)
        notify = self.calls('notify')
        self.assertEqual(len(notify), 1)
        self.assertIn('Nightly push landed ' + self.sha1[:12], json.dumps(notify[0]))
        builds = [c for c in self.calls('npm-other')]
        self.assertEqual(builds, [], 'the refresh step is gone')
        self.assertFalse(self.lock.exists(), 'single-flight lock released at terminal')
        self.assertFalse((self.wt_root / 'release').exists(), 'the worktree is removed when the run ends')

    def test_the_terminal_line_is_the_last_and_only_release_line(self):
        res = self.run_flow()
        lines = [l for l in res.stdout.splitlines() if l.strip()]
        self.assertTrue(lines[-1].startswith('RELEASE PROMOTED release='), lines[-3:])
        self.assertEqual(sum(1 for l in lines if l.startswith('RELEASE ')), 1)

    def test_fr02_pinned_push_ignores_head_movement(self):
        path = self.seed_journal()
        sha2 = self._commit('g.txt', 'three')
        self.assertNotEqual(sha2, self.sha1)
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertEqual(self.origin_main(), self.sha1, 'only the PINNED sha may ship')
        self.assertEqual(self.calls('gate')[0]['wt_head'], self.sha1)

    def test_fr03_nothing_to_push_is_release_quiet(self):
        self._rm_tree(self.origin)
        self._rm_tree(self.repo)
        self._init_repos(synced=True)
        self.set_config()
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(_last(res), f'RELEASE QUIET release={self.sha1[:12]}')
        self.assertEqual(self.calls('gate'), [])
        self.assert_no_notify()

    def test_gate_red_once_is_re_run_once_on_the_same_sha(self):
        self.cfg(gate=[{'exit': 10, 'out': 'gate: pa-test FAILED (exit 10)\nGATE_EXIT=10'},
                       {'exit': 0, 'out': 'GATE_EXIT=0'}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        gate = self.calls('gate')
        self.assertEqual(len(gate), 2)
        self.assertEqual({g['wt_head'] for g in gate}, {self.sha1})
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'))

    def test_gate_red_twice_stops_without_a_push_or_a_page(self):
        self.cfg(gate=[{'exit': 10, 'out': 'gate: pa-test FAILED (exit 10)\nGATE_EXIT=10'}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(len(self.calls('gate')), 2)
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=red-after-fixes')
        self.assertEqual(self.origin_main(), self.sha0)
        self.assertEqual(self.calls('pa-release-fix'), [], 'the degenerate flow has no fixer and no judge')
        self.assertEqual(self.journal()['status'], 'failed')
        self.assert_no_notify()

    def test_privacy_hit_stops_before_any_push(self):
        self.cfg(scan_exit=1, scan_out='SCAN DIRTY')
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=privacy-hit')
        self.assertEqual(self.origin_main(), self.sha0)

    def test_fr23_worktree_swapped_during_gate_is_terminal_no_push(self):
        self.cfg(gate_swap_to=self.sha0)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'crashed')
        self.assertIn('NOT pushed', res.stdout)
        self.assertEqual(self.origin_main(), self.sha0, 'nothing may be pushed')
        self.assertEqual(len(self.calls('gate')), 1, 'the swapped tree is never re-gated')
        self.assert_no_notify()
        self.assertFalse(self.lock.exists())

    def test_fr24_a_leftover_dirty_worktree_is_recreated_clean(self):
        self.wt_root.mkdir(parents=True)
        self.wt_root = Path(os.path.realpath(self.wt_root))
        wt = self.wt_root / 'release'
        self._git('worktree', 'add', '--detach', str(wt), self.sha0)
        (wt / 'pa' / 'package-lock.json').write_text('{"dirty":true}\n', encoding='utf-8')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        gate = self.calls('gate')
        self.assertEqual(gate[0]['wt_head'], self.sha1)
        self.assertEqual(gate[0]['wt_dirty'], '', 'the gate saw a dirty tracked tree')

    def test_fr08a_install_two_failures_then_green(self):
        self.cfg(npm_ci_fail=2)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        self.assertEqual(j['attempts']['install'], 3)
        self.assertEqual(self.origin_main(), self.sha1)

    def test_fr08b_install_three_failures_crashes(self):
        self.cfg(npm_ci_fail=3)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'crashed')
        self.assertIn('flow crashed at install', res.stdout)
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual(self.origin_main(), self.sha0)

    def test_fr09_gate_without_gate_exit_is_transient(self):
        self.cfg(gate=[{'exit': 1, 'out': 'killed by the OOM reaper'}, {'exit': 0, 'out': 'GATE_EXIT=0'}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(len(self.calls('gate')), 2)
        self.assertEqual(self.journal()['status'], 'succeeded')

    def test_fr12_disk_floor_stops_the_night_with_the_release_key(self):
        self.set_config(flow={'disk_floor_gb': 8})
        res = self.run_flow(extra={'PA_FLOW_DISK_FREE_GB': '1'})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=disk-floor')
        self.assertEqual(self.calls('gate'), [])

    def test_fr20_env_probe_failure_names_tool(self):
        self.cfg(npm_version_fail=True)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('flow crashed at env', res.stdout)
        self.assertEqual(self.journal()['status'], 'crashed')

    def test_fr13_resume_skips_done_steps_by_key(self):
        path = self.mid_run_kill()
        before = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(before['steps']['install']['status'], 'done')
        ci_before = len(self.calls('npm-ci'))
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        after = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(after['status'], 'succeeded')
        self.assertEqual(len(self.calls('npm-ci')), ci_before, 'install must be skipped on key match')
        self.assertEqual(after['steps']['worktree']['completedAtMs'],
                         before['steps']['worktree']['completedAtMs'], 'worktree skipped')
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertFalse(self.lock.exists())
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'))

    def test_fr27_resume_kill_cap_stops_flow_without_running_gate(self):
        path = self.seed_journal(attempts={'gate': 5})
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('the gate step was interrupted 5 times', res.stdout)
        j = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(j['status'], 'failed')
        self.assertEqual(j['attempts']['gate'], 5, 'the cap Stop must not increment attempts')
        self.assertEqual(self.calls('gate'), [], 'gate must NOT be invoked')
        self.assertEqual(self.origin_main(), self.sha0, 'nothing pushed')
        self.assert_no_notify()

    def test_fr27b_below_cap_step_runs_normally(self):
        path = self.seed_journal(attempts={'gate': 4})
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('interrupted', res.stdout)
        self.assertEqual(len(self.calls('gate')), 1)
        self.assertEqual(self.origin_main(), self.sha1)

    def test_fr27c_post_push_steps_exempt_from_cap(self):
        path = self.seed_journal(attempts={'ci': 50, 'push': 50, 'report': 50})
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('interrupted', res.stdout)
        self.assertEqual(self.origin_main(), self.sha1)

    def test_fr15_double_spawn_guard_silent(self):
        path = self.seed_journal(pid=os.getpid(), heartbeatAtMs=int(time.time() * 1000))
        raw = path.read_text(encoding='utf-8')
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), '')
        self.assertEqual([c for c in self.calls() if c['tool'] != 'pa-flow-config'], [])
        self.assertEqual(path.read_text(encoding='utf-8'), raw)

    def test_fr16_ci_red_prints_the_marker_with_the_run_url(self):
        self.cfg(gh_list=[{'name': 'pa-test', 'status': 'completed', 'conclusion': 'failure', 'databaseId': 777}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn(f'pushed {self.sha1[:12]}, but CI failed', res.stdout)
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=red-after-fixes')
        self.assertEqual(self.origin_main(), self.sha1)

    def test_ci_runs_are_listed_per_commit_with_the_repo_flag(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        argv = self.calls('gh-list')[0]['argv']
        self.assertEqual(argv[argv.index('--commit') + 1], self.sha1)

    def test_ci_skipped_and_success_runs_are_green(self):
        self.cfg(gh_list=[{'name': 'PII scan', 'status': 'completed', 'conclusion': 'skipped', 'databaseId': 888},
                          {'name': 'CI', 'status': 'completed', 'conclusion': 'success', 'databaseId': 777}])
        res = self.run_flow()
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'))

    def test_fr17_ci_cap_is_unverified_but_the_push_stands(self):
        self.cfg(gh_list=[{'name': 'CI', 'status': 'in_progress', 'conclusion': '', 'databaseId': 777}])
        res = self.run_flow(extra={'PA_PUSH_FLOW_CAPS': json.dumps({'backoffMs': 50, 'ciPollMs': 100, 'ci': 1500})})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('CI verdict unverified tonight', res.stdout)
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertEqual(self.origin_main(), self.sha1)

    def test_fr18_rejected_push_prints_the_diverged_marker(self):
        other = self.tmp / 'other'
        subprocess.run(['git', 'clone', '-q', str(self.origin), str(other)], check=True)
        subprocess.run(['git', '-C', str(other), 'config', 'user.email', 'o@example.invalid'])
        subprocess.run(['git', '-C', str(other), 'config', 'user.name', 'o'])
        theirs = self._commit('theirs.txt', 'theirs', cwd=other)
        self._git('push', 'origin', 'HEAD:main', cwd=other)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.origin_main(), theirs)
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=main-not-ancestor')

    def test_fr21a_live_lock_second_instance_exits_instantly(self):
        self.seed_lock(os.getpid())
        raw = self.lock.read_text(encoding='utf-8')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), SKIP_LINE.format(pid=os.getpid()))
        self.assertEqual(self.journals(), [])
        self.assertEqual(self.lock.read_text(encoding='utf-8'), raw)

    def test_fr21b_true_concurrency_exactly_one_reaches_terminal(self):
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        a = self.start_flow()
        b = self.start_flow()
        done = self.wait_for(lambda: a.poll() is not None or b.poll() is not None, 90)
        self.assertTrue(done, 'neither instance exited while the gate was held')
        loser, winner = (a, b) if a.poll() is not None else (b, a)
        self.assertEqual(loser.returncode, 0)
        self.assertRegex(self.out_of(loser).strip(), r'^single-flight: run already active \(pid \d+\)$')
        barrier.write_text('go')
        self.assertEqual(winner.wait(timeout=180), 0, self.out_of(winner))
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertEqual(len(self.calls('gate')), 1)

    def test_fr21c_dead_pid_lock_removed_and_proceeds(self):
        self.seed_lock(self._dead_pid())
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertFalse(self.lock.exists())

    def test_fr21e_garbage_lock_is_stale(self):
        self.seed_lock(0, raw='this is not json')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')

    def test_fr22_heartbeat_advances_while_running(self):
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        p = self.start_flow(extra={'PA_PUSH_FLOW_HEARTBEAT_MS': '150'})
        self.assertTrue(self.wait_for(lambda: (self.shim / 'gate-started').exists(), 120), self.out_of(p))
        first = self.journal()['heartbeatAtMs']
        self.assertTrue(self.wait_for(lambda: any(j['heartbeatAtMs'] > first for j in self.journals()), 10),
                        'heartbeatAtMs never advanced')
        self.assertEqual(self.journals()[0]['status'], 'running')
        barrier.write_text('go')
        self.assertEqual(p.wait(timeout=180), 0)
        self.assertEqual(self.journal()['status'], 'succeeded')

    def test_unsupported_flow_prints_a_line_and_exits_0(self):
        res = self.run_flow(['--flow', 'nonsense'])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('unsupported flow nonsense', res.stdout)
        self.assertEqual(self.journals(), [])


class TestReleaseFlow(FlowCase):
    """The non-degenerate release (machine branches, merge and release branches on a public remote):
    precheck outcomes, the power step and the full green run through the `pa flow` verbs."""

    def setUp(self):
        super().setUp()
        self.init_public()
        self.set_config(non_degenerate=True)

    def nights(self):
        f = self.pa_home / 'flow' / 'nights.jsonl'
        return [json.loads(l) for l in f.read_text(encoding='utf-8').splitlines() if l.strip()] if f.exists() else []

    def statuses(self):
        return [c['phase'] for c in self.calls('pa-flow-status')]

    def pages(self):
        return [json.dumps(c) for c in self.calls('notify')]

    @staticmethod
    def caps_env(**caps):
        return {'PA_PUSH_FLOW_CAPS': json.dumps({'backoffMs': 50, 'ciPollMs': 100, **caps})}

    @staticmethod
    def tonight():
        return datetime.date.today().strftime('%Y-%m-%d')

    def seed_terminal(self, night, reason):
        flowdir = self.pa_home / 'flow'
        flowdir.mkdir(parents=True, exist_ok=True)
        (flowdir / 'nights.jsonl').write_text(json.dumps(
            {'v': 1, 'night': night, 'event': 'terminal', 'at': '2026-12-04T23:05:00Z', 'runId': 'old',
             'result': 'DEFERRED', 'class': 'minor', 'reason': reason, 'detail': None}) + '\n', encoding='utf-8')

    def test_battery_is_a_deferred_night_before_any_lock_or_worktree(self):
        res = self.run_flow(extra={'PA_PUSH_FLOW_POWER_CMD':
                                   f'{_PY} -c "print(\\"Now drawing from \'Battery Power\'\\")"'})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=not-on-ac-power')
        self.assertEqual(self.calls('pa-flow-lock'), [])
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual(self.public_ref('main'), self.sha0, 'the release branch must not move')
        self.assertEqual([(r['event'], r['result'], r['class'], r['reason']) for r in self.nights()],
                         [('terminal', 'DEFERRED', 'minor', 'not-on-ac-power')])
        self.assertIn('release-done:DEFERRED', self.statuses())

    def test_ac_power_runs_the_whole_release(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{self.sha1[:12]} pullback=done',
                         res.stdout)
        self.assertEqual(self.public_ref('main'), self.sha1)
        run_id = self.journal()['runId']
        lock = self.calls('pa-flow-lock')
        self.assertEqual([c['verb'] for c in lock], ['acquire', 'release'])
        promote = self.calls('pa-flow-promote')
        self.assertEqual((promote[0]['to'], promote[0]['expect']), (self.sha1, self.sha0))
        gate = self.calls('gate')
        self.assertEqual(len(gate), 1)
        self.assertEqual(gate[0]['env']['PA_GATE_FULL'], 'code')
        self.assertEqual(gate[0]['env']['PA_GATE_BASE'], self.sha0)
        self.assertEqual(gate[0]['env']['PA_GATE_SHA'], self.sha1)
        self.assertEqual(gate[0]['env']['PA_PYTHON'], self.flow_python())
        self.assertEqual(self.calls('pa-update-from')[0]['which'], 'release')
        self.assertTrue(self.statuses()[0].startswith('release-running:'))
        self.assertEqual(self.statuses()[-1], 'release-done:PROMOTED')
        self.assertEqual([(r['result'], r['class']) for r in self.nights()], [('PROMOTED', 'ok')])
        self.assertEqual(self.pages(), [], 'a green night pages nobody')
        self.assertTrue(run_id)

    def test_ci_is_listed_on_the_configured_public_repo(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        lists = self.calls('gh-list')
        self.assertTrue(lists, res.stdout)
        argv = lists[0]['argv']
        self.assertEqual(argv[argv.index('-R') + 1], 'owner/name')
        self.assertEqual(argv[argv.index('--commit') + 1], self.sha1)

    # ---- share: finished changes go to the merge branch by themselves (operator, 17 Dec 2026) ----
    def machine_branch(self, rev):
        self._git('branch', '-f', 'mac', rev)

    def test_finished_changes_are_shared_first_and_released_the_same_night(self):
        sha2 = self._commit('g.txt', 'three')
        self.machine_branch(sha2)
        self.cfg(share_publishes=sha2, share_line=f'FLOW SHARE PUBLISHED approval=a merge=x..y commit={sha2}')
        res = self.run_flow()
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{sha2[:12]} pullback=done', res.stdout)
        self.assertEqual(self.public_ref('main'), sha2)
        self.assertEqual(self.calls('gate')[0]['env']['PA_GATE_SHA'], sha2, 'the tests judge the commit just shared')
        self.assertEqual(self.journal()['steps']['share']['verdict'], 'published')

    def test_a_private_hit_before_sharing_stops_the_night_and_pages(self):
        self.machine_branch(self._commit('g.txt', 'three'))
        self.cfg(share_line='FLOW SHARE HIT locations=3', share_exit=6)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=privacy-hit', res.stdout)
        self.assertEqual((self.public_ref('merge'), self.public_ref('main')), (self.sha1, self.sha0))
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual(len(self.pages()), 1)
        self.assertIn('nothing was published', self.calls('notify')[0]['body'])

    def test_a_read_that_does_not_finish_never_shares_and_defers_the_night(self):
        self.machine_branch(self._commit('g.txt', 'three'))
        self.cfg(share_line='FLOW SHARE FAILED reason=scan-incomplete detail=strict judged 1/9, stopped class=quota', share_exit=1)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=privacy-unfinished', res.stdout)
        self.assertEqual(len(self.calls('pa-flow-share')), 1)
        self.assertEqual((self.public_ref('merge'), self.public_ref('main')), (self.sha1, self.sha0), 'nothing moved')
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual(self.pages(), [])
        self.assertIn('stopped class=quota', self.nights()[0]['detail'])
        self.assertTrue(self.statuses()[0].startswith('release-running:'), 'the share step is already visible to the other machine')

    def test_an_unfinished_read_before_main_defers_the_night_too(self):
        self.cfg(privacy_line='FLOW PRIVACY FAILED reason=scan-incomplete detail=strict judged 1/9', privacy_exit=1)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=privacy-unfinished', res.stdout)
        self.assertEqual(self.calls('pa-flow-promote'), [])
        self.assertEqual(self.public_ref('main'), self.sha0)
        self.assertEqual([c['verb'] for c in self.calls('pa-flow-lock')], ['acquire', 'release'])

    def test_nothing_new_skips_the_read_and_still_releases_merge(self):
        self.machine_branch(self.sha1)
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'), res.stdout)
        self.assertEqual(self.calls('pa-flow-share'), [])
        self.assertEqual(self.journal()['steps']['share']['verdict'], 'nothing-new')

    def test_outside_commits_on_merge_are_released_before_this_machine_shares(self):
        self.machine_branch(self._commit('g.txt', 'three'))
        self.cfg(share_plan=['SYNC-IN PLAN aaaaaaaaaaaa own', 'SYNC-IN PLAN bbbbbbbbbbbb stretch'])
        res = self.run_flow()
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{self.sha1[:12]} pullback=done', res.stdout)
        self.assertEqual(self.calls('pa-flow-share'), [])
        self.assertEqual([c['dry'] for c in self.calls('pa-share-sync')], [True], 'the live trunk is not touched')

    def test_own_publications_are_recorded_before_sharing(self):
        self.machine_branch(self._commit('g.txt', 'three'))
        self.cfg(share_plan=['SYNC-IN PLAN aaaaaaaaaaaa own'])
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'), res.stdout)
        self.assertEqual([c['dry'] for c in self.calls('pa-share-sync')], [True, False])
        self.assertEqual(len(self.calls('pa-flow-share')), 1)

    def test_the_flows_own_publication_with_a_candidate_this_trunk_lacks_is_shared_the_same_night(self):
        sha2 = self._commit('g.txt', 'three')
        self.machine_branch(sha2)
        self.cfg(share_plan=['SYNC-IN PLAN aaaaaaaaaaaa own candidate=bbbbbbbbbbbb'],
                 share_publishes=sha2, share_line=f'FLOW SHARE PUBLISHED approval=a merge=x..y commit={sha2}')
        res = self.run_flow()
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{sha2[:12]} pullback=done', res.stdout)
        self.assertEqual([c['dry'] for c in self.calls('pa-share-sync')], [True, False])

    def test_an_own_publication_that_does_not_merge_leaves_no_worktree_and_merge_is_still_released(self):
        self.machine_branch(self._commit('g.txt', 'three'))
        self.cfg(share_plan=['SYNC-IN PLAN aaaaaaaaaaaa own candidate=bbbbbbbbbbbb'], share_sync_exit=3,
                 share_sync=['SYNC-IN CONFLICT worktree=D:/example/sync files=1', 'UPDATE FROM merge CONFLICT'])
        res = self.run_flow()
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{self.sha1[:12]} pullback=done', res.stdout)
        self.assertEqual([c['worktree'] for c in self.calls('pa-share-abort')], ['D:/example/sync'])
        self.assertEqual(self.calls('pa-flow-share'), [])

    def test_changes_that_cannot_be_shared_are_not_a_quiet_night(self):
        self._git('push', 'public', f'{self.sha1}:refs/heads/main')
        self.machine_branch(self._commit('g.txt', 'three'))
        self.cfg(share_plan=['SYNC-IN PLAN aaaaaaaaaaaa stretch'])
        self.assertEqual(_last(self.run_flow()), 'RELEASE DEFERRED reason=share-blocked')

    # ---- CI: jobs that never got a runner, slow runs, one rerun of a red ----
    NEVER_RAN = {'jobs': [{'name': 'macos', 'conclusion': 'cancelled', 'steps': [], 'databaseId': 1},
                          {'name': 'linux', 'conclusion': 'success', 'steps': [{'name': 's'}], 'databaseId': 2}]}
    RED = {'jobs': [{'name': 'linux', 'conclusion': 'failure', 'steps': [{'name': 's', 'conclusion': 'failure'}], 'databaseId': 2}]}

    @staticmethod
    def ci(conclusion):
        return [{'name': 'CI', 'status': 'completed', 'conclusion': conclusion, 'databaseId': 777}]

    def test_a_ci_job_that_never_got_a_runner_is_rerun_and_the_night_is_released(self):
        self.cfg(gh_runs=[self.ci('failure'), self.ci('success')], gh_view=self.NEVER_RAN)
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'), res.stdout)
        self.assertEqual([c['argv'] for c in self.calls('gh-rerun')], [['run', 'rerun', '777', '--failed', '-R', 'owner/name']])
        self.assertEqual(self.calls('pa-release-fix'), [], 'nothing in the code to repair')

    def test_a_ci_job_that_never_gets_a_runner_defers_after_three_reruns(self):
        self.cfg(gh_list=self.ci('failure'), gh_view=self.NEVER_RAN)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=ci-infra', res.stdout)
        self.assertEqual(len(self.calls('gh-rerun')), 3)
        self.assertEqual(self.calls('pa-release-fix'), [])

    def test_a_ci_run_that_never_appears_defers_without_a_fixer(self):
        self.cfg(gh_list=[])
        res = self.run_flow(extra=self.caps_env(ciNoRunMs=500))
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=ci-infra', res.stdout)
        self.assertEqual(self.calls('pa-release-fix'), [])

    def test_a_red_ci_run_that_passes_its_rerun_is_released(self):
        self.cfg(gh_runs=[self.ci('failure'), self.ci('success')], gh_view=self.RED)
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'), res.stdout)
        self.assertEqual(len(self.calls('gh-rerun')), 1)

    def test_a_ci_run_that_stays_red_goes_to_the_fixer_after_one_rerun(self):
        self.cfg(gh_list=self.ci('failure'), gh_view=self.RED)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=red-after-fixes', res.stdout)
        self.assertEqual(len(self.calls('gh-rerun')), 1)
        self.assertEqual(len(self.calls('pa-release-fix')), 2)
        self.assertEqual(self.pages(), [], 'the retry job owns this page')

    def test_ci_of_a_published_repair_is_waited_for_under_its_own_cap(self):
        self.cfg(gate=[{'exit': 1, 'out': 'GATE_EXIT=1'}, {'exit': 1, 'out': 'GATE_EXIT=1'}, {'exit': 0, 'out': 'GATE_EXIT=0'}],
                 fixer=True, gh_pending_polls=8)
        res = self.run_flow(extra=self.caps_env(ci=300, fixci=60_000))
        self.assertTrue(_last(res).startswith('RELEASE FIXED-PROMOTED'), res.stdout)

    def test_a_retry_after_a_ci_wait_finishes_the_same_merge_tip(self):
        self.seed_terminal(self.tonight(), 'ci-timeout')
        self.machine_branch(self._commit('g.txt', 'three'))
        res = self.run_flow()
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{self.sha1[:12]} pullback=done', res.stdout)
        self.assertEqual(self.calls('pa-flow-share'), [], 'a new share would start the CI wait over')

    # ---- repairs ----
    RED_GATE = {'exit': 1, 'out': 'not ok 7 - the clock test\nGATE_EXIT=1'}
    GREEN_GATE = {'exit': 0, 'out': 'GATE_EXIT=0'}

    def test_a_fix_gate_that_is_red_once_is_run_again_before_the_repair_is_thrown_away(self):
        self.cfg(gate=[self.RED_GATE, self.RED_GATE, self.RED_GATE, self.GREEN_GATE], fixer=True)
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE FIXED-PROMOTED'), res.stdout)
        self.assertEqual(len(self.calls('pa-release-fix')), 1, 'the accepted repair is kept')

    def test_the_next_repair_is_told_why_the_last_one_was_thrown_away(self):
        red2 = {'exit': 1, 'out': 'not ok 9 - the second story\nGATE_EXIT=1'}
        self.cfg(gate=[self.RED_GATE, self.RED_GATE, red2, red2, self.GREEN_GATE], fixer=True)
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE FIXED-PROMOTED'), res.stdout)
        first, second = [c['failure'] for c in self.calls('pa-release-fix')]
        self.assertNotIn('the second story', first)
        self.assertIn('the clock test', second)
        self.assertIn('Repair attempt 1 was thrown away (fix gate red', second)
        self.assertIn('not ok 9 - the second story', second)

    @staticmethod
    def red_far_above_the_tail(*failed, gap=500):
        noise = [f'noise {i}' for i in range(gap)]
        lines = [l for name in failed for l in (name, *noise)]
        return {'exit': 1, 'out': '\n'.join([*lines, 'GATE_EXIT=1'])}

    def test_a_failed_test_far_above_the_tail_reaches_the_fixer(self):
        main = self.red_far_above_the_tail('not ok 1 - the first story')
        fix = self.red_far_above_the_tail('    not ok 2 - the second story')
        self.cfg(gate=[main, main, fix, fix, self.GREEN_GATE], fixer=True)
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE FIXED-PROMOTED'), res.stdout)
        first, second = [c['failure'] for c in self.calls('pa-release-fix')]
        self.assertIn('not ok 1 - the first story', first)
        self.assertIn('noise 499', first, 'the last lines still follow')
        self.assertNotIn('noise 100\n', first, 'only 25 lines follow a failed test before the tail')
        self.assertIn('not ok 2 - the second story', second, 'a red fix gate is composed the same way')

    def test_failed_test_sections_are_deduplicated_and_capped(self):
        adjacent = 'not ok 1 - alpha story\nnot ok 2 - beta story'
        many = [f'not ok {i} - story number {i:02d}' for i in range(3, 43)]
        red = self.red_far_above_the_tail(adjacent, *many, gap=300)
        self.cfg(gate=[red, red, self.GREEN_GATE], fixer=True)
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE FIXED-PROMOTED'), res.stdout)
        failure = self.calls('pa-release-fix')[0]['failure']
        self.assertEqual(failure.count('beta story'), 1, 'overlapping sections are written once')
        # 27 lines for the adjacent pair and 26 for each later one: 22 later sections fit whole in 600.
        self.assertIn('story number 24', failure)
        self.assertNotIn('story number 26', failure)

    def test_the_next_repair_reads_the_verifiers_objection(self):
        self.cfg(gate=[self.RED_GATE, self.RED_GATE, self.GREEN_GATE], fixer=True,
                 verdicts=['The change hides the failure.\nFIX VERDICT: REJECT hides it', 'FIX VERDICT: ACCEPT'])
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE FIXED-PROMOTED'), res.stdout)
        self.assertIn('The change hides the failure.', self.calls('pa-release-fix')[1]['failure'])

    def test_a_repair_still_starts_an_hour_before_the_end_of_the_window(self):
        self.set_config(non_degenerate=True, flow={'nightly': {'start': '23:00', 'deadline': '06:00'}})
        self.cfg(gate=[self.RED_GATE, self.RED_GATE, self.GREEN_GATE], fixer=True)
        res = self.run_flow(extra={'PA_FLOW_NOW': '2026-12-06T05:00:00'})
        self.assertTrue(_last(res).startswith('RELEASE FIXED-PROMOTED'), res.stdout)

    def test_a_retry_of_the_night_publishes_its_repair_on_a_branch_of_its_own(self):
        self.cfg(gate=[self.RED_GATE, self.RED_GATE, self.GREEN_GATE, self.RED_GATE, self.RED_GATE, self.GREEN_GATE],
                 fixer=True, gh_list=[{'name': 'CI', 'status': 'in_progress', 'conclusion': '', 'databaseId': 777}])
        first = self.run_flow(extra=self.caps_env(ci=500, fixci=500))
        self.assertEqual(_last(first), 'RELEASE DEFERRED reason=ci-timeout', first.stdout)
        self._git('push', '--force', 'public', f'{self.sha1}:refs/heads/merge')  # the second repair does not descend from the first
        self.cfg(gh_list=self.ci('success'))
        second = self.run_flow()
        self.assertTrue(_last(second).startswith('RELEASE FIXED-PROMOTED'), second.stdout)
        branches = [c['branch'] for c in self.calls('pa-flow-handover')]
        self.assertEqual(len(set(branches)), 2, branches)
        for b in branches:
            self.assertRegex(b, r'^fix/\d{8}-\d+$')

    def privacy_commits(self):
        return [c['argv'][c['argv'].index('--commit') + 1] for c in self.calls('pa-flow-privacy')]

    def test_a_resumed_run_moves_main_only_to_a_commit_it_read_itself(self):
        repair = self._commit('fix.txt', 'repair')
        self._git('push', 'public', f'{repair}:refs/heads/merge')
        path = self.seed_journal(runId='pf-20261223-230000-aaaa', night='2026-12-23', finalSha=repair,
                                 attempts={'gate': 2, 'fixprivacy': 1}, fix={'started': 1, 'rejected': 0})
        res = self.run_flow(['--resume', str(path)])
        self.assertIn(self.public_ref('main'), self.privacy_commits(), 'main holds a commit no read passed in this run')
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'), res.stdout)

    def resume_after_a_landed_repair(self, **attempts):
        """A repaired run died after main moved and before the promotion was journalled."""
        repair = self._commit('fix.txt', 'repair')
        self._git('push', 'public', f'{repair}:refs/heads/merge', f'{repair}:refs/heads/main')
        path = self.seed_journal(runId='pf-20261223-230000-cccc', night='2026-12-23', finalSha=repair,
                                 attempts={'gate': 2, 'fixprivacy': 1, **attempts}, fix={'started': 1, 'rejected': 0},
                                 steps={'fixprivacy': {'status': 'done'}})
        self.cfg(gate=[self.RED_GATE])  # the pinned commit is as red as it was: that is why it was repaired
        return repair, self.run_flow(['--resume', str(path)])

    def test_a_resume_after_a_landed_repair_finishes_and_moves_nothing(self):
        repair, res = self.resume_after_a_landed_repair(promote=1)
        self.assertEqual(_last(res), f'RELEASE FIXED-PROMOTED release={self.sha0[:12]}..{repair[:12]} '
                                     f'fix={repair[:12]} pullback=done', res.stdout)
        self.assertEqual((self.public_ref('main'), self.public_ref('merge')), (repair, repair))
        self.assertEqual([self.calls(t) for t in ('gate', 'pa-release-fix', 'pa-flow-promote')], [[], [], []])
        self.assertEqual(self.journal()['steps']['promote']['key'], repair)

    def test_a_resume_without_a_promote_attempt_judges_the_pinned_commit_again(self):
        _, res = self.resume_after_a_landed_repair()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=red-after-fixes', res.stdout)
        self.assertTrue(self.calls('gate'))

    def test_a_fix_gate_that_dies_without_a_verdict_is_started_again(self):
        self.cfg(gate=[self.RED_GATE, self.RED_GATE, {'exit': 124, 'out': 'killed'}, self.GREEN_GATE], fixer=True)
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE FIXED-PROMOTED'), res.stdout)
        self.assertEqual(len(self.calls('pa-release-fix')), 1)

    def test_a_fix_gate_that_dies_twice_is_recorded_as_a_gate_that_died(self):
        self.cfg(gate=[self.RED_GATE, self.RED_GATE, {'exit': 124, 'out': 'killed'}], fixer=True)
        self.run_flow()
        row = self.nights()[-1]
        self.assertEqual(row['reason'], 'crashed')
        self.assertTrue(row['detail'].startswith('fixgate died'), row['detail'])  # release-nightly counts on these words

    UNEXPLAINED = ['FLOW PRIVACY UNEXPLAINED commit=abc', 7]

    def test_an_unexplained_commit_is_read_again_before_it_counts(self):
        self.cfg(privacy_lines=[self.UNEXPLAINED, self.UNEXPLAINED, ['FLOW PRIVACY CLEAN commits=1', 0]])
        res = self.run_flow()
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'), res.stdout)
        self.assertEqual(len(self.privacy_commits()), 3)

    def test_a_commit_unexplained_three_times_stops_the_night(self):
        self.cfg(privacy_lines=[self.UNEXPLAINED])
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=unexplained-public-commit', res.stdout)
        self.assertEqual(len(self.privacy_commits()), 3)

    def test_a_privacy_hit_is_never_read_again(self):
        self.cfg(privacy_line='FLOW PRIVACY HIT locations=2', privacy_exit=6)
        self.run_flow()
        self.assertEqual(len(self.privacy_commits()), 1)

    def test_a_promotion_that_already_landed_is_promoted(self):
        self.cfg(promote_refuses='expect-mismatch', promote_lands=True)
        res = self.run_flow()
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{self.sha1[:12]} pullback=done', res.stdout)
        self.assertEqual(self.pages(), [])

    def test_a_mismatch_with_main_somewhere_else_still_stops(self):
        self.cfg(promote_refuses='expect-mismatch')
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=main-not-ancestor', res.stdout)

    def test_the_fixer_reads_the_failed_steps_of_a_red_ci_run(self):
        # The line shape of `gh run view --log-failed`: job, step, then a timestamp (a BOM before a job's first one).
        prefix = 'Build + test (ubuntu)\tUNKNOWN STEP\t'
        stamp = '2026-12-24T08:37:14.1220831Z '
        filler = (prefix + stamp + 'x' * 100 + '\n') * 30_000  # more than the runner keeps of a command's output
        log = self.tmp / 'ci.log'
        log.write_text(prefix + '\ufeff' + stamp + 'not ok 3 - the ci story\n' + filler, encoding='utf-8')
        self.cfg(gh_list=self.ci('failure'), gh_view=self.RED, gh_log_file=str(log))
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=red-after-fixes', res.stdout[-2000:])
        self.assertIn('\nnot ok 3 - the ci story\n', self.calls('pa-release-fix')[0]['failure'])
        self.assertEqual(self.calls('gh-log')[0]['argv'], ['run', 'view', '777', '--log-failed', '-R', 'owner/name'])

    def test_a_ci_log_that_cannot_be_fetched_leaves_the_failure_text_as_it_was(self):
        self.cfg(gh_list=self.ci('failure'), gh_view=self.RED)
        self.run_flow()
        self.assertEqual(self.calls('pa-release-fix')[0]['failure'],
                         f'The CI run for {self.sha1[:12]} ended red: CI: failure\n'
                         'https://github.com/owner/name/actions/runs/777\n')

    def test_a_retry_after_no_ci_run_appeared_shares_again(self):
        self.machine_branch(self.sha1)
        self.cfg(gh_list=[])
        first = self.run_flow(extra=self.caps_env(ciNoRunMs=500))
        self.assertEqual(_last(first), 'RELEASE DEFERRED reason=ci-infra', first.stdout)
        sha2 = self._commit('g.txt', 'three')
        self.machine_branch(sha2)
        self.cfg(gh_list=self.ci('success'), share_publishes=sha2,
                 share_line=f'FLOW SHARE PUBLISHED approval=a merge=x..y commit={sha2}')
        second = self.run_flow()
        self.assertEqual(_last(second), f'RELEASE PROMOTED release={self.sha0[:12]}..{sha2[:12]} pullback=done', second.stdout)

    # ---- a long run stays the only one, and belongs to the night it finishes ----
    def test_a_run_past_midnight_keeps_the_night_it_started_for(self):
        self.set_config(non_degenerate=True, flow={'nightly': {'start': '23:00', 'deadline': '06:00'}})
        self.run_flow(extra={'PA_FLOW_NOW': '2026-12-06T02:00:00'})
        self.assertEqual([r['night'] for r in self.nights()], ['2026-12-05'])

    def test_a_long_run_keeps_both_of_its_locks_young(self):
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        p = self.start_flow(extra={**self.caps_env(statusEveryMs=700), 'PA_PUSH_FLOW_HEARTBEAT_MS': '150'})
        self.assertTrue(self.wait_for(lambda: (self.shim / 'gate-started').exists(), 120), self.out_of(p))
        at = lambda: json.loads(self.lock.read_text(encoding='utf-8'))['atMs']
        first = at()
        verbs = lambda: [c['verb'] for c in self.calls('pa-flow-lock')]
        self.assertTrue(self.wait_for(lambda: at() > first and len(verbs()) >= 2, 60), verbs())
        barrier.write_text('go')
        p.wait(timeout=120)
        self.assertEqual(verbs()[-1], 'release', 'no refresh may land after the release')
        self.assertEqual(set(verbs()[:-1]), {'acquire'})

    def test_a_run_that_is_already_pinned_does_not_share_again(self):
        self.machine_branch(self._commit('g.txt', 'three'))
        self.cfg(share_line='FLOW SHARE HIT locations=3', share_exit=6, gate=[{'exit': 0, 'out': 'died'}])
        self.jdir.mkdir(parents=True, exist_ok=True)
        path = self.jdir / 'pf-20261217-230000-aaaa.json'
        path.write_text(json.dumps({'schemaVersion': 1, 'runId': 'pf-20261217-230000-aaaa', 'status': 'running', 'pid': 1,
                                    'startedAtMs': 1, 'heartbeatAtMs': 1, 'attempts': {}, 'steps': {}, 'night': '2026-12-17',
                                    'pinned': {'targetSha': self.sha1, 'originTipAtStart': self.sha0}}), encoding='utf-8')
        self.run_flow(['--resume', str(path)])
        self.assertEqual(self.calls('pa-flow-share'), [])

    def test_merge_equal_to_release_is_quiet_and_touches_nothing(self):
        self._git('push', 'public', f'{self.sha1}:refs/heads/main')
        res = self.run_flow()
        self.assertEqual(_last(res), f'RELEASE QUIET release={self.sha1[:12]}')
        self.assertEqual(self.calls('pa-flow-lock'), [])
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual([(r['result'], r['class']) for r in self.nights()], [('QUIET', 'quiet')])

    def test_gh_auth_is_checked_with_the_active_flag_and_a_failure_defers_the_night(self):
        self.cfg(gh_auth_exit=1)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=gh-unavailable')
        self.assertEqual(self.calls('gh-auth')[0]['argv'], ['auth', 'status', '--active'])
        self.assertEqual(self.calls('pa-flow-lock'), [])

    def test_a_privacy_hit_is_a_major_stop_and_the_lock_is_released(self):
        self.cfg(privacy_line='FLOW PRIVACY HIT locations=2')
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=privacy-hit')
        self.assertEqual(self.public_ref('main'), self.sha0)
        self.assertEqual([c['verb'] for c in self.calls('pa-flow-lock')], ['acquire', 'release'])
        self.assertEqual(len(self.pages()), 1)
        self.assertEqual([(r['result'], r['class'], r['reason']) for r in self.nights()],
                         [('STOPPED', 'major', 'privacy-hit')])

    def test_a_busy_public_write_lock_defers_the_night(self):
        self.cfg(lock_exit=9)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=lock-busy')
        self.assertEqual(self.calls('gate'), [])

    def test_disk_below_the_floor_stops_the_night(self):
        self.set_config(non_degenerate=True, flow={'disk_floor_gb': 8})
        res = self.run_flow(extra={'PA_FLOW_DISK_FREE_GB': '2'})
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=disk-floor')
        self.assertEqual(self.calls('gate'), [])

    def test_the_second_consecutive_minor_night_pages(self):
        yesterday = (datetime.date.today() - datetime.timedelta(days=1)).strftime('%Y-%m-%d')
        flowdir = self.pa_home / 'flow'
        flowdir.mkdir(parents=True, exist_ok=True)
        (flowdir / 'nights.jsonl').write_text(json.dumps(
            {'v': 1, 'night': yesterday, 'event': 'terminal', 'at': '2026-12-04T23:05:00Z', 'runId': 'old',
             'result': 'DEFERRED', 'class': 'minor', 'reason': 'gh-unavailable', 'detail': None}) + '\n',
            encoding='utf-8')
        self.cfg(gh_auth_exit=1)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=gh-unavailable')
        self.assertEqual(len(self.pages()), 1)

    def test_one_minor_night_does_not_page(self):
        self.cfg(gh_auth_exit=1)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=gh-unavailable')
        self.assertEqual(self.pages(), [])


class TestCaps(FlowCase):
    def test_print_caps_is_one_json_line(self):
        res = self.run_flow(['--print-caps'])
        self.assertEqual(res.returncode, 0, res.stderr)
        doc = json.loads(res.stdout.strip())
        self.assertEqual(doc['wallCapMin'], 1260)
        self.assertEqual(self.journals(), [])


class TestBuildChildEnv(unittest.TestCase):
    """2026-12-16: a push check or an update must not inherit the lane setting.
    Under PA_FREE_STACK_LANE=1 a build writes only dist-test and exits 0, so the
    flow would report the code live while live dist is unchanged."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='child-env-test-'))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _lane_keys(self, base, pin_path):
        helper = self.tmp / 'env.mjs'
        helper.write_text(
            'import { buildChildEnv } from ' + json.dumps(_SCRIPT.as_uri()) + ';\n'
            'const env = buildChildEnv(' + json.dumps(base) + ', ' + json.dumps(str(pin_path)) + ', {});\n'
            'console.log(JSON.stringify(Object.keys(env).filter((k) => k.toUpperCase() === "PA_FREE_STACK_LANE")));\n',
            encoding='utf-8')
        res = subprocess.run([_NODE, str(helper)], capture_output=True, text=True, timeout=120)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        return json.loads(res.stdout.strip().splitlines()[-1])

    def test_lane_marker_is_dropped_from_inherited_and_pinned_env(self):
        base = dict(os.environ)
        base['PA_FREE_STACK_LANE'] = '1'
        if _IS_WIN:
            base['Pa_Free_Stack_Lane'] = '1'  # the same variable on Windows
        pin = self.tmp / 'pin.json'
        pin.write_text(json.dumps({'PA_FREE_STACK_LANE': '1'}), encoding='utf-8')
        self.assertEqual(self._lane_keys(base, pin), [])


class TestRedFilesOnSha(unittest.TestCase):
    """Spec 2.8 fixgate input: the files red on M by name (WP-16 verify).

    redFilesOnSha gathers them from two fail-open sources: the per-file gate
    journal's `failed` entries (<paHome>/gate-journal/<sha>.files.json —
    greens are never red) and unittest FAIL/ERROR module names harvested from
    the run's gate log (python has no per-file journal). An absent source
    contributes nothing; the blast-radius lane still runs regardless."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='red-files-test-'))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _read(self, pa_home, sha, gate_log):
        helper = self.tmp / 'reader.mjs'
        helper.write_text(
            'import { redFilesOnSha } from ' + json.dumps(_SCRIPT.as_uri()) + ';\n'
            'const out = redFilesOnSha({ paHome: ' + json.dumps(str(pa_home)) + ','
            ' sha: ' + json.dumps(sha) + ','
            ' gateLogPath: ' + json.dumps(str(gate_log)) + ' });\n'
            'console.log(JSON.stringify(out));\n',
            encoding='utf-8')
        res = subprocess.run([_NODE, str(helper)], capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        return json.loads(res.stdout.strip().splitlines()[-1])

    def test_a_module_that_does_not_import_is_named_by_its_own_file(self):
        log = self.tmp / 'gate.log'
        log.write_text('ERROR: test_broken (unittest.loader._FailedTest.test_broken)\n'
                       'ImportError: Failed to import test module: test_broken\n', encoding='utf-8')
        self.assertEqual(self._read(self.tmp / 'pa-home', 'a' * 40, log), ['pa/scripts/tests/test_broken.py'])

    def test_failed_journal_entries_and_log_modules_are_returned(self):
        sha = 'a' * 40
        gj = self.tmp / 'pa-home' / 'gate-journal'
        gj.mkdir(parents=True)
        (gj / f'{sha}.files.json').write_text(json.dumps({
            'sha': sha,
            'files': {
                '/wt/pa/tests/red.test.ts': {'status': 'failed'},
                '/wt/pa/tests/green.test.ts': {'status': 'green'},
                '/wt/projects/voice-inbox/src/tests/vi_red.test.ts': {'status': 'failed'},
            },
        }), encoding='utf-8')
        log = self.tmp / 'gate.log'
        log.write_text(
            'gate: pa-test :: npm test\n'
            'not ok 1 - something\n'
            'FAIL: test_py_case (test_sample_mod.SomeClass.test_x)\n'
            'ERROR: test_broken (test_other_mod.TC)\n'
            'ok 2 - fine\n',
            encoding='utf-8')
        out = self._read(self.tmp / 'pa-home', sha, log)
        self.assertEqual(sorted(out), sorted([
            '/wt/pa/tests/red.test.ts',
            '/wt/projects/voice-inbox/src/tests/vi_red.test.ts',
            'pa/scripts/tests/test_sample_mod.py',
            'pa/scripts/tests/test_other_mod.py',
        ]))

    def test_wrong_sha_journal_and_missing_log_contribute_nothing(self):
        sha = 'b' * 40
        gj = self.tmp / 'pa-home' / 'gate-journal'
        gj.mkdir(parents=True)
        (gj / f'{sha}.files.json').write_text(json.dumps({
            'sha': 'c' * 40,  # filename sha != doc sha = a different run's record
            'files': {'/wt/pa/tests/red.test.ts': {'status': 'failed'}},
        }), encoding='utf-8')
        out = self._read(self.tmp / 'pa-home', sha, self.tmp / 'missing.log')
        self.assertEqual(out, [])


if __name__ == '__main__':
    unittest.main()
