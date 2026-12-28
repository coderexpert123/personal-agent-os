/**
 * `pa rules` — feedback-rules store CLI (AI-165).
 *
 * Spec: the AI-165 feedback-as-rules spec (2026-08-27) §3.3 (WP-C).
 *
 * Subcommands:
 * - list [--active] [--json]    List rules
 * - show <id>          Show full rule as JSON
 * - supersede <id> --reason "<text>"    Supersede a rule
 * - accept <id> [--reason "<text>"]    Accept pending rule
 */

import { loadRules, supersedeRule, acceptRule, type FeedbackRule } from '../lib/feedback-rules.js';

interface RulesOptions {
  subcommand: string;
  id?: string;
  active?: boolean;
  reason?: string;
  json?: boolean;
}

const RULES_USAGE =
  'Usage: pa rules list [--active] [--json] | show <id> | supersede <id> --reason "…" | accept <id> [--reason "…"]';

function requireValue(value: string | undefined, flag: string): string {
  if (value === undefined) throw new Error(`${flag} requires a value`);
  return value;
}

/**
 * Pure argv parser. Throws on unknown flags or usage errors.
 */
export function parseRulesArgs(argv: string[]): RulesOptions {
  if (argv.length === 0) {
    throw new Error('no subcommand provided');
  }

  const subcommand = argv[0];
  const opts: RulesOptions = { subcommand };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--active':
        opts.active = true;
        break;
      case '--reason':
        opts.reason = requireValue(argv[++i], '--reason');
        break;
      case '--json':
        opts.json = true;
        break;
      case '--':
        // End of flags
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`unrecognized option: ${arg}`);
        }
        // Positional argument (id)
        if (!opts.id) {
          opts.id = arg;
        } else {
          throw new Error(`too many arguments: ${arg}`);
        }
    }
  }

  return opts;
}

/**
 * Render a rule in list format: `- <id>  <status|SUPERSEDED>  <scope>  <key>  (<created_at date>)`
 */
function renderRuleListLine(rule: FeedbackRule): string {
  const status = rule.superseded_by !== null ? 'SUPERSEDED' : rule.status.toUpperCase();
  const createdDate = new Date(rule.created_at).toISOString().split('T')[0];
  return `- ${rule.id}  ${status}  ${rule.scope}  ${rule.key}  (${createdDate})`;
}

/**
 * List command.
 */
function listCommand(opts: RulesOptions): number {
  const rules = loadRules();
  const filtered = opts.active ? rules.filter(r => r.status === 'active' && r.superseded_by === null) : rules;

  if (opts.json) {
    console.log(JSON.stringify(filtered));
    return 0;
  }
  if (rules.length === 0) {
    console.log('No rules defined.');
    return 0;
  }

  filtered.forEach(r => console.log(renderRuleListLine(r)));
  return 0;
}

/**
 * Show command — display full rule as pretty JSON.
 */
function showCommand(opts: RulesOptions): number {
  if (!opts.id) {
    console.error('Error: show requires <id>');
    return 2;
  }

  const rules = loadRules();
  const rule = rules.find(r => r.id === opts.id);

  if (!rule) {
    console.error('Error: rule not found');
    return 1;
  }

  console.log(JSON.stringify(rule, null, 2));
  return 0;
}

/**
 * Supersede command.
 */
async function supersedeCommand(opts: RulesOptions): Promise<number> {
  if (!opts.id) {
    console.error('Error: supersede requires <id>');
    return 2;
  }

  if (!opts.reason) {
    console.error(RULES_USAGE);
    console.error('Error: --reason is required for supersede');
    return 2;
  }

  const result = await supersedeRule(opts.id, 'operator', opts.reason);
  if (!result.ok) {
    console.error(`Error: ${result.error}`);
    return 1;
  }

  console.log(`Superseded ${opts.id}.`);
  return 0;
}

/**
 * Accept command.
 */
async function acceptCommand(opts: RulesOptions): Promise<number> {
  if (!opts.id) {
    console.error('Error: accept requires <id>');
    return 2;
  }

  const result = await acceptRule(opts.id, opts.reason);
  if (!result.ok) {
    console.error(`Error: ${result.error}`);
    return 1;
  }

  console.log(`Accepted ${opts.id} (now active).`);
  return 0;
}

/**
 * Main command dispatcher.
 */
export async function rulesCommand(argv: string[]): Promise<number> {
  let opts: RulesOptions;
  try {
    opts = parseRulesArgs(argv);
  } catch (err) {
    console.error(RULES_USAGE);
    console.error((err as Error).message);
    return 2;
  }

  switch (opts.subcommand) {
    case 'list':
      return listCommand(opts);

    case 'show':
      return showCommand(opts);

    case 'supersede':
      return await supersedeCommand(opts);

    case 'accept':
      return await acceptCommand(opts);

    default:
      console.error(RULES_USAGE);
      console.error(`Error: unknown subcommand: ${opts.subcommand}`);
      return 2;
  }
}
