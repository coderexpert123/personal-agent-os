/**
 * The environment of a vendor program pa starts itself (a version, usage or
 * sign-in check): no stored password at all. The rule is the one for helper
 * runs, worker-exec's stripUnlistedSecrets. A plain
 * setting (a folder, a proxy) stays exactly as the caller has it in `base`,
 * also when the caller changed or removed it.
 */
import type { WorkerConfig } from '../types.js';

export function vendorCommandEnv(cli: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Loaded on call: worker-exec imports modules that use this one.
  const { stripUnlistedSecrets, CREDENTIAL_NAME_RE } = require('../worker-exec.js') as typeof import('../worker-exec.js');
  const env = { ...base };
  const plain = Object.keys({ ...process.env, ...base }).filter((name) => !CREDENTIAL_NAME_RE.test(name));
  stripUnlistedSecrets(env, { name: cli, secret_allowlist: plain } as unknown as WorkerConfig);
  return env;
}
