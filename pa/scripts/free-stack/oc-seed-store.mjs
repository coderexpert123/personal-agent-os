// Seeds a run's private OpenCode store with the model list from the user's own store.
// OpenCode 2 keeps its model list in the store (kv 'models-dev:catalog') and fetches it in the
// background, so a run on an EMPTY store asks for its model before the list exists and dies at
// once with "Model unavailable" (measured 2026-12-28: 6 of 8 free models, all fine on a warm store).
// Copies the table structure, the migration ledger and that ONE kv row; never sessions, never
// credentials (a private store must not resume or sign in as anything).
// Usage: node oc-seed-store.mjs <new-store.db> [source.db]. Best effort: always exits 0, and any
// problem leaves NO file behind, which is the unseeded behavior.
import { existsSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEY = 'models-dev:catalog';
const [dest, srcArg] = process.argv.slice(2);
const src = srcArg || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db');
const tmp = `${dest}.seed`;
const drop = () => { for (const s of ['', '-wal', '-shm', '-journal']) rmSync(tmp + s, { force: true }); };

if (dest && !existsSync(dest) && existsSync(src)) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    drop();
    const from = new DatabaseSync(src, { readOnly: true });
    const row = from.prepare('SELECT * FROM kv WHERE key = ?').get(KEY);
    if (row) {
      const to = new DatabaseSync(tmp);
      const put = (table, r) => {
        const cols = Object.keys(r);
        to.prepare(`INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
          .run(...Object.values(r));
      };
      to.exec('BEGIN');
      const schema = from.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'table' DESC, rowid").all();
      for (const { sql } of schema) to.exec(sql);
      for (const r of from.prepare('SELECT * FROM migration').all()) put('migration', r);
      put('kv', row);
      to.exec('COMMIT');
      to.close();
      renameSync(tmp, dest);
    }
    from.close();
  } catch {
    drop();
  }
}
