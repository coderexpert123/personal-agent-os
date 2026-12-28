/**
 * Which profile uses the phone (operator, 27 Dec 2026: "the live mode for this should always be controlled through the
 * personal profile"). `"controlled_by": "personal"` in this profile's voice-inbox/phone-control.json says that one does;
 * without it this profile uses the phone itself. Read on every call, so the setting needs no restart.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from './config.js';

export function phoneControlledBy(home = paHome()): string | undefined {
  try {
    const by = (JSON.parse(readFileSync(join(home, 'voice-inbox', 'phone-control.json'), 'utf8')) as { controlled_by?: unknown } | null)?.controlled_by;
    return typeof by === 'string' && /^[a-z][a-z0-9-]{0,30}$/.test(by) ? by : undefined;
  } catch {
    return undefined;
  }
}

const PHONE_BULLET = '- The operator\u2019s phone:';

/** The worker rules with the phone bullet saying that steps on the phone are handed to that profile. */
export function rulesForPhone(rules: string, by: string | undefined): string {
  if (by === undefined) return rules;
  const bullet = PHONE_BULLET + ' this profile does not use it; the <by> profile does, live mode included (operator, 27 Dec 2026). When a step has to happen on the phone, hand it over: write into a file what to do and in which app, everything the <by> assistant needs to know for it from here (names, numbers, texts, links; never a credential), what counts as done, and for a payment the amount and the payee; run `pa bus peer <by> --task <task_id> --body-file <file>` and end your turn. It asks the operator for the yes, does it on the phone and answers here as a new turn; when it asks back for something only this profile knows, answer that. Never run phone_control.py here, and never list taps for the operator instead.'
    .replaceAll('<by>', by);
  const lines = rules.split('\n');
  const at = lines.findIndex((line) => line.startsWith(PHONE_BULLET));
  if (at < 0) return rules + '\n' + bullet;
  lines[at] = bullet;
  return lines.join('\n');
}
