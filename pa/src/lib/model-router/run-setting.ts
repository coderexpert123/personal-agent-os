// What the running model is told about its own setting (operator, 2026-12-18,
// vi-fc9b2a6e57e7: "does the model know which model it is, which effort it is
// and what its capabilities are? Is it making an informed decision to hand
// over?"). The step-up rule asked a run to judge whether the turn is "harder
// than your model or thinking level can do well" without saying which level it
// runs at, what that level is for, or whether anything stronger exists. This
// section gives it those facts from the same guides the routing brain reads.

import { loadModelResolutionDeps, modelGuide } from './model-resolution.js';
import type { ModelResolutionDeps } from './model-resolution.js';
import { SHIPPED_MODEL_GUIDES } from './model-guides.js';

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function family(id: string): string {
  return id.split(/[-.]/)[0] ?? id;
}

/** Ids of guided models in the same family that cost more than `id` (the
 *  guides' price is the light-to-strong order), cheapest first. */
function strongerModels(id: string, deps: ModelResolutionDeps | undefined): string[] {
  const own = modelGuide(id, deps)?.price;
  if (own === undefined) return [];
  const ids = new Set([...Object.keys(SHIPPED_MODEL_GUIDES), ...Object.keys(deps?.researchedGuides ?? {})]);
  return [...ids]
    .filter((m) => m !== id && family(m) === family(id))
    .map((m) => ({ m, p: modelGuide(m, deps)?.price }))
    .filter((x): x is { m: string; p: number } => x.p !== undefined && x.p > own)
    .sort((a, b) => a.p - b.p)
    .map((x) => x.m);
}

/** What is above `model` at `effort`: more thinking on it, and stronger
 *  models of the same family. Both empty = nothing known above. */
export function settingAbove(model: string, effort: string | undefined, deps?: ModelResolutionDeps): { higher: string[]; stronger: string[] } {
  const d = deps ?? loadModelResolutionDeps();
  const guide = modelGuide(model, d);
  const idx = effort ? LEVELS.indexOf(effort as (typeof LEVELS)[number]) : -1;
  const higher = idx >= 0 ? LEVELS.slice(idx + 1).filter((l) => guide === undefined || guide.efforts[l] !== undefined) : [];
  return { higher, stronger: strongerModels(model, d) };
}

/** The "## This run" prompt section for a turn about to run on `model` at
 *  `effort`. '' when the model is unknown. Never throws. */
export function runSettingSection(model: string | undefined, effort: string | undefined, deps?: ModelResolutionDeps): string {
  if (!model) return '';
  try {
    const d = deps ?? loadModelResolutionDeps();
    const guide = modelGuide(model, d);
    const level = effort && effort !== '' ? effort : undefined;
    const lines: string[] = [];
    lines.push(`You are running on ${model}${level ? ` at ${level} thinking` : ''}. The routing brain chose this setting for this turn from every model switched on, using their tests, user votes and the notes below: it judged this the right model and thinking level for this work, so do the work with it. If a backup took over because the first choice was busy, the PA_WORKER_MODEL and PA_WORKER_EFFORT environment values name the setting actually running.`);
    if (guide?.about) lines.push(`- This model: ${guide.about}`);
    if (level && guide?.efforts[level]) lines.push(`- ${level} thinking on it: ${guide.efforts[level]}`);
    const idx = level ? LEVELS.indexOf(level as (typeof LEVELS)[number]) : -1;
    const { higher, stronger } = settingAbove(model, level, d);
    const above: string[] = [];
    if (higher.length > 0) above.push(`more thinking on this model (${higher.join(', ')})`);
    if (stronger.length > 0) above.push(`a stronger model (${stronger.join(', ')}), where switched on`);
    if (above.length > 0) {
      lines.push(`- Above this: ${above.join(', or ')}.`);
    } else if (idx >= 0) {
      lines.push('- Nothing stronger is known above this setting: a step up would only run the same setting again, so finish the work yourself.');
    }
    lines.push('- The decision to move up is not yours: if the work turns out to need more than what this setting is for (not merely longer), hand it to the routing brain with step_up.py and end your run. The brain, which holds every model\'s notes, decides whether this same setting carries on or a stronger one takes over.');
    return `## This run\n${lines.join('\n')}`;
  } catch {
    return '';
  }
}
