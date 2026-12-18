/** `pa flow share` (operator decision 2026-12-17: finished changes go public every night without a "push"): put this
 *  machine branch's finished commits on the public merge branch, privacy read FIRST. Nobody looks at the changes before
 *  they go out, so nothing reaches the public repo until the full read of exactly that commit, and of the public
 *  message that goes with it, is clean. Then the usual handover and publication run under one lock, so the watch job's
 *  `publish --pending` cannot take the approval in between. Uncommitted work is never shared. */
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { handover } from './handover.js';
import { acquireLock, releaseLock } from './lock.js';
import { fullRead } from './privacy.js';
import { LOCK_WAIT_SEC, publishOne } from './publish.js';
import { flowNow, runGit, sha12, type FlowContext } from './run-git.js';

export interface ShareResult { line: string; code: number }

const AREAS: Array<[prefix: string, name: string]> = [
  ['projects/voice-inbox/', 'Inbox app'], ['projects/', 'Other projects'], ['pa/', 'Assistant core'],
  ['docs/', 'Documentation'], ['.claude/', 'Skills'], ['.github/', 'Public checks'],
];

/** The public commit message: the date and how many files changed in each part. Private commit subjects never go in. */
export function shareMessage(paths: string[], now: Date): string {
  const counts = new Map<string, number>();
  for (const p of paths) {
    const name = AREAS.find(([prefix]) => p.startsWith(prefix))?.[1] ?? 'Project files';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const names = [...new Set([...AREAS.map(([, name]) => name), 'Project files'])].filter((n) => counts.has(n));
  const day = `${now.getDate()} ${now.toLocaleString('en-GB', { month: 'long' })} ${now.getFullYear()}`;
  return `Nightly update, ${day}\n\nFiles changed in each part:\n${names.map((n) => `- ${n}: ${counts.get(n)}`).join('\n')}\n`;
}

export async function share(ctx: FlowContext, o: { task?: string } = {}): Promise<ShareResult> {
  const { refs } = ctx;
  const cwd = ctx.trunk;
  const failed = (reason: string): ShareResult => ({ line: `FLOW SHARE FAILED reason=${reason}`, code: 1 });
  const mergeRef = `refs/remotes/${refs.public_remote}/${refs.merge_branch}`;
  if (runGit(['fetch', '--quiet', '--no-tags', refs.public_remote, `+refs/heads/${refs.merge_branch}:${mergeRef}`], { cwd }).code !== 0) return failed('cannot-fetch-public');
  const rev = (x: string): string => runGit(['rev-parse', '--verify', '-q', x], { cwd }).stdout.trim();
  const merge = rev(`${mergeRef}^{commit}`);
  const candidate = rev(`refs/heads/${refs.machine_branch}^{commit}`);
  if (!merge || !candidate) return failed('unknown-revision');
  if (rev(`${candidate}^{tree}`) === rev(`${merge}^{tree}`)) return { line: `FLOW SHARE NOTHING-NEW merge=${sha12(merge)}`, code: 0 };
  if (runGit(['merge-base', '--is-ancestor', merge, candidate], { cwd }).code !== 0) {
    return { line: `FLOW SHARE STALE-BASE merge=${sha12(merge)} candidate=${sha12(candidate)}`, code: 4 };
  }
  const diff = runGit(['diff', '--name-only', '-z', merge, candidate], { cwd });
  if (diff.code !== 0) return failed('cannot-diff');
  const message = shareMessage(diff.stdout.split('\0').filter(Boolean), flowNow());

  const read = fullRead(ctx, cwd, candidate, message);
  if (read.kind === 'hit') return { line: `FLOW SHARE HIT locations=${read.locations}`, code: 6 };
  if (read.kind === 'failed') return failed(read.reason);

  const holder = `share:${process.pid}`;
  const lock = await acquireLock(ctx.paHome, holder, process.pid, LOCK_WAIT_SEC);
  if (!lock.ok) return failed('lock-busy');
  const dir = join(ctx.paHome, 'flow', 'tmp');
  const mf = join(dir, `share-${process.pid}.txt`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(mf, message);
    const h = handover(ctx, { messageFile: mf, task: o.task, candidate });
    const tag = /^APPROVAL: (\S+)$/.exec(h.lines[0] ?? '')?.[1];
    if (!tag) return failed((h.lines[h.lines.length - 1] ?? '').replace(/^FLOW HANDOVER /, 'handover ') || 'handover');
    const p = await publishOne(ctx, tag, { lockHolder: holder });
    if (p.kind !== 'published') return failed(p.line.replace(/^FLOW PUBLISH /, 'publish '));
    return { line: p.line.replace(/^FLOW PUBLISH PUBLISHED /, 'FLOW SHARE PUBLISHED '), code: 0 };
  } finally {
    rmSync(mf, { force: true });
    releaseLock(ctx.paHome, holder);
  }
}
