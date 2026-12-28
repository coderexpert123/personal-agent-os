import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { readFileSync, readdirSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { vendorCommandEnv } from './vendor-env.js';

/**
 * Which subscription (or API key) each assistant on this machine spends, as a one-way fingerprint.
 *
 * Two machines with the same fingerprint for an assistant draw on one allowance. Only the fingerprint
 * ever leaves this module: no account id, address, key or token is returned, logged or written.
 * An assistant whose account cannot be read gives nothing, and is then never treated as shared.
 */
export interface SubscriptionDeps {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Output of `devin auth status`; null when it cannot run. */
  devinStatus?: () => string | null;
}

function text(path: string): string | null {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

function json(path: string): Record<string, any> {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return v !== null && typeof v === 'object' ? (v as Record<string, any>) : {};
  } catch { return {}; }
}

/** The payload of a JWT, unverified: it only names the account this machine already uses. */
function jwtPayload(token: unknown): Record<string, any> {
  if (typeof token !== 'string') return {};
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, any>; } catch { return {}; }
}

function envFileValue(path: string, name: string): string | undefined {
  const m = new RegExp(`^\\s*(?:export\\s+)?${name}=(.*)$`, 'm').exec(text(path) ?? '');
  const v = m?.[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  return v || undefined;
}

function runDevinStatus(): string | null {
  const r = spawnSync('devin', ['auth', 'status'], {
    encoding: 'utf8', timeout: 20_000, windowsHide: true, shell: process.platform === 'win32',
    env: vendorCommandEnv('devin'),
  });
  return r.status === 0 ? r.stdout : null;
}

/** Antigravity keeps its sign-in in the system keychain; its newest log that names the account says which. */
function agyAccount(home: string): string | undefined {
  const dir = join(home, '.gemini', 'antigravity-cli', 'log');
  try {
    const logs = readdirSync(dir).filter((n) => n.endsWith('.log'))
      .map((n) => ({ path: join(dir, n), at: statSync(join(dir, n)).mtimeMs }))
      .sort((a, b) => b.at - a.at).slice(0, 10);
    for (const { path } of logs) {
      const all = [...(text(path) ?? '').matchAll(/authenticated successfully as (\S+@\S+)/g)];
      if (all.length > 0) return all[all.length - 1][1].toLowerCase();
    }
  } catch { /* never signed in here */ }
  return undefined;
}

const READERS: Record<string, (home: string, env: NodeJS.ProcessEnv, deps: SubscriptionDeps) => Array<string | undefined>> = {
  claude: (home, env) => {
    const a = json(join(env.CLAUDE_CONFIG_DIR || home, '.claude.json')).oauthAccount ?? {};
    return [a.accountUuid, a.organizationUuid];
  },
  codex: (home, env) => {
    const f = json(join(env.CODEX_HOME || join(home, '.codex'), 'auth.json'));
    return f.tokens?.account_id ? [f.tokens.account_id, jwtPayload(f.tokens.id_token).sub] : [f.OPENAI_API_KEY];
  },
  devin: (_home, _env, deps) => {
    const out = (deps.devinStatus ?? runDevinStatus)() ?? '';
    return [/User ID:\s*(\S+)/.exec(out)?.[1], /Team ID:\s*(\S+)/.exec(out)?.[1]];
  },
  grok: (home) => {
    const a = Object.values(json(join(home, '.grok', 'auth.json')))[0] as Record<string, any> | undefined;
    return [a?.user_id, a?.team_id];
  },
  kilo: (home) => [jwtPayload(json(join(home, '.local', 'share', 'kilo', 'auth.json')).kilo?.access).kiloUserId],
  agy: (home) => [agyAccount(home)],
  aclaude: (home, env) => [text(env.ACLAUDE_API_KEY_FILE || join(home, '.bk-api-key'))?.trim()],
  deepseek: (home, env) => [env.DEEPSEEK_API_KEY
    || envFileValue(env.DSCLAUDE_ENV_FILE || join(home, '.config', 'deepseek', 'env'), 'DEEPSEEK_API_KEY')],
  zclaude: (home, env) => [env.ZHIPU_API_KEY
    || envFileValue(join(home, '.claude', 'secrets.env'), 'ZHIPU_API_KEY')
    || envFileValue(join(home, '.pa', 'secrets.env'), 'ZHIPU_API_KEY')],
};

/** `{ assistant: fingerprint }` for the named assistants whose account this machine can tell. */
export function subscriptionIds(workers: readonly string[], deps: SubscriptionDeps = {}): Record<string, string> {
  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const out: Record<string, string> = {};
  for (const w of workers) {
    let parts: Array<string | undefined>;
    try { parts = READERS[w]?.(home, env, deps) ?? []; } catch { parts = []; }
    if (typeof parts[0] !== 'string' || parts[0] === '') continue;
    out[w] = createHash('sha256').update(`pa-subscription:${w}:${parts.map((p) => p ?? '').join(':')}`).digest('hex').slice(0, 20);
  }
  return out;
}
