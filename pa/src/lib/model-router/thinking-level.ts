// Thinking level for a helper picked by name (operator, 2026-12-16: "keep the
// thinking flexible, let the routing brain decide it, give enough information
// to the routing brain").
//
// A picked worker the policy table does not rank (the "only when picked" local
// model) reaches its hop with no effort: the 1..5 score is projected only for
// table workers, and a fixed score -> level map would hide what each level is
// worth on THAT model. So a worker whose `tunables.effort` carries a `guide`
// (value -> what was measured at that level) gets ONE focused ask on its own
// dispatches, with the guide as the options.
//
// Config-driven: no worker is named here. No guide, fewer than two guided
// values, or an effort the operator picked = no ask. Never throws; any failure
// returns undefined and the worker's own `tunables.effort.default` serves.

import type { WorkerConfig } from '../../types.js';
import { askSystemOne } from '../typesafe-client.js';
import type { AskOptions, TypeSafeRequest, TypeSafeResult } from '../typesafe-client.js';
import { logger } from '../log.js';

const TEXT_CHARS = 4000;
const CONTEXT_CHARS = 2000;

export const THINKING_LEVEL_INSTRUCTIONS =
  'One assistant will answer this turn. Choose how much it should think first. Each option says what was measured ' +
  'for this assistant at that level. Choose the quickest level that will still get this turn right: a wrong answer ' +
  'costs more than a short wait, but thinking longer than the turn needs only adds delay. Read context_digest too: ' +
  'a short follow-up can continue hard work.';

export interface ThinkingLevelInput {
  worker: WorkerConfig | undefined;
  text: string;
  contextDigest?: string;
  ask?: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;
}

/** The guided levels of a worker, in guide order; [] when it has no usable guide. */
export function guidedLevels(worker: WorkerConfig | undefined): Array<[string, string]> {
  const entries = Object.entries(worker?.tunables?.effort?.guide ?? {});
  return entries.length >= 2 ? entries : [];
}

export async function decideThinkingLevel(input: ThinkingLevelInput): Promise<string | undefined> {
  try {
    const levels = guidedLevels(input.worker);
    if (levels.length === 0 || input.text.trim() === '') return undefined;
    const about = input.worker?.tunables?.effort?.description;
    const result = await (input.ask ?? askSystemOne)({
      state: {
        text: input.text.slice(0, TEXT_CHARS),
        context_digest: (input.contextDigest ?? '').slice(0, CONTEXT_CHARS),
        ...(about ? { assistant: about } : {}),
      },
      questions: {
        thinking: {
          type: 'choice',
          instructions: THINKING_LEVEL_INSTRUCTIONS,
          criteria: Object.fromEntries(levels.map(([value, what]) => [value, { what, not_for: undefined, examples: [] as string[] }])),
        },
      },
    }, { purpose: 'thinking-level', lenient: true });
    if (!result.ok) {
      logger.warn('thinking-level', `no answer (${result.error}); ${input.worker?.name} uses its default level`);
      return undefined;
    }
    const a = result.answers.thinking;
    if (!a || a.type !== 'choice' || !levels.some(([value]) => value === a.choice)) return undefined;
    logger.info('thinking-level', `${input.worker?.name}: ${a.choice}`, { confidence: a.confidence });
    return a.choice;
  } catch {
    return undefined;
  }
}
