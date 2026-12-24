import { randomBytes } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { paHome } from '../paths.js';
import { sha256, type OwnerFile } from '../lib/shared-limits/owner.js';
import { readLink, readShared, readView, sharedPath, writeJson, type SharedLink } from '../lib/shared-limits/store.js';

const USAGE = `usage: pa shared-limits status
       pa shared-limits add <computer> --url <address of this computer's app> --out <file>
       pa shared-limits join <file>
       pa shared-limits remove <computer>`;

const NAME = /^[\w.-]{1,40}$/;

/**
 * `add` runs on the computer that keeps the limits: it makes a key for one computer and writes that
 * computer's link file. `join` runs on the other one and takes the file in. The key is never printed.
 */
export function sharedLimitsCommand(args: string[], home = paHome(), print: (line: string) => void = console.log): number {
  const [verb, target] = args;
  const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i > 0 ? args[i + 1] : undefined; };
  const owner = readShared<OwnerFile>(home, 'owner') ?? { machines: {} };

  if (verb === 'status') {
    const link = readLink(home);
    const view = readView(home);
    print(JSON.stringify({
      owner: Object.keys(owner.machines).length > 0, computers: Object.keys(owner.machines),
      linked_as: link?.machine ?? null, address: link?.url ?? null,
      down_since: view?.down_since ? new Date(view.down_since).toISOString() : null, last_heard: view ? new Date(view.at).toISOString() : null,
      others: view?.peers.map((p) => ({ computer: p.machine, profile: p.profile, heard: new Date(p.at).toISOString(), same: p.same, different: p.different, busy: p.busy })) ?? [],
    }, null, 2));
    return 0;
  }
  if (verb === 'add' && target && NAME.test(target)) {
    const url = opt('--url');
    const out = opt('--out');
    if (!url || !out || !/^https?:\/\//.test(url)) { print(USAGE); return 1; }
    const key = randomBytes(32).toString('base64url');
    writeFileSync(out, `${JSON.stringify({ machine: target, url, key } satisfies SharedLink)}\n`, { mode: 0o600, flag: 'wx' });
    writeJson(sharedPath(home, 'owner'), { machines: { ...owner.machines, [target]: { key_sha256: sha256(key) } } } satisfies OwnerFile);
    print(`${target} may use the shared limits here. Its link file (it holds the key): ${out}`);
    return 0;
  }
  if (verb === 'join' && target) {
    const l = JSON.parse(readFileSync(target, 'utf8')) as SharedLink;
    if (!NAME.test(l.machine ?? '') || !l.url || !l.key) { print('not a link file'); return 1; }
    writeJson(sharedPath(home, 'link'), { machine: l.machine, url: l.url, key: l.key });
    print(`linked as ${l.machine}`);
    return 0;
  }
  if (verb === 'remove' && target && target in owner.machines) {
    delete owner.machines[target];
    writeJson(sharedPath(home, 'owner'), owner);
    print(`${target} may no longer use the shared limits`);
    return 0;
  }
  print(USAGE);
  return 1;
}
