// What each model is for, and what each of its effort levels is for (operator,
// 2026-12-16, vi-2c3f28927205: "the routing brain should be able to use all the
// efforts across all models, and make an intelligent judgment based on the
// metadata of those models").
//
// Data only. `run-level.ts` turns a guide into the options the routing brain
// chooses from, so a model with a guide can be picked at every level named here
// and a model without one keeps the score rules. Lookup (`modelGuide` below): the capabilities overlay's `guide`, then the daily
// research layer, then this seed; the three merge level by level.
//
// Keyed by the id without its effort suffix. Read 2026-12-16 from the makers'
// own pages:
//   Claude  platform.claude.com/docs/en/build-with-claude/effort and each
//           model's migration guide
//   GPT     developers.openai.com/api/docs/guides/reasoning
//   Gemini  ai.google.dev/gemini-api/docs/thinking
//   SWE     docs.devin.ai (names the levels and the medium default, no advice
//           per level, so those texts only state the order)
// How good a model is, is a number and not text: model-scores.ts (tests and user
// votes per level, from a private file). `benchmarks` here is only for what that
// number cannot say.
// `reviews`: CodeRabbit (Opus 5.5, Sonnet 5.5, GPT-5.6), Every's Vibe Check and
// a newsletter's reaction round-up (Opus 5.5), The New Stack (Fable 5.2,
// GPT-5.6 Sol, SWE-2.1), layer3labs and deeplearning.ai (Haiku 5.5). A model
// with no real user reviews says so. The daily research refreshes both.

import type { ModelResolutionDeps } from './model-resolution.js';

export interface ModelGuide {
  /** What the model is for and what it costs against its siblings. */
  about?: string;
  /** A test fact the score cannot say, such as "only the maker tested it". */
  benchmarks?: string;
  /** What independent users and reviewers report. */
  reviews?: string;
  /** Output price in USD per million tokens: the order from light to strong
   *  among one worker's models. Absent = the order is unknown. */
  price?: number;
  /** Effort level -> what that level is for on THIS model. */
  efforts: Record<string, string>;
}

/** What a thinking level is for on a model nobody wrote notes for yet. */
export const GENERAL_LEVELS: Readonly<Record<string, string>> = {
  low: 'Quick, clear work: a short answer, a lookup, a small edit.',
  medium: 'Ordinary work that needs some judgment.',
  high: 'Hard work: difficult debugging, careful review, planning with many parts.',
  xhigh: 'Only where high falls short. Much slower.',
  max: 'Rare: the hardest problems, where time does not matter.',
};

const GPT_EFFORTS: Readonly<Record<string, string>> = {
  low: 'Data analysis, drafting, straightforward coding, chat and support work, with a small wait.',
  medium: 'The maker\'s starting point for most work: planning, judgment, agentic coding, research, spreadsheets and slides.',
  high: 'Hard reasoning, complex debugging, deep planning and high-value work where quality matters more than time.',
  xhigh: 'Deep research, security and code review, and long agentic runs, only where the extra time and cost clearly pay.',
  max: 'Only the most complex, quality-first tasks.',
};

export const SHIPPED_MODEL_GUIDES: Readonly<Record<string, ModelGuide>> = {
  /** Original SHIPPED_MODEL_GUIDES entries follow... */
  'claude-haiku-5-5': {
    price: 0.5,
    reviews: 'Liked for high-volume small jobs and as a helper for simple lookups. Behind Sonnet on every published test. Few independent user reviews yet.',
    about: 'Fastest and by far the cheapest (about 1/20 the price of Sonnet). For very simple turns: a greeting, thanks, one quick question or lookup. Not for work that needs judgment, writing that will be shared, or changing, fixing, deleting or setting up anything.',
    efforts: {
      low: 'Chat, short tool tasks and simple requests. Cheapest and fastest. More likely to skip a search or a check.',
      medium: 'The maker\'s starting point for most work on this model.',
      high: 'Knowledge work, longer tasks and following instructions strictly.',
      xhigh: 'Only where a clear quality gain justifies much longer thinking; a stronger model is usually the better choice.',
      max: 'Only where a clear quality gain justifies the longest thinking; a stronger model is usually the better choice.',
    },
  },
  'claude-sonnet-5-5': {
    price: 10,
    reviews: 'Good and fast on routine coding and code review. Reviewers say it does not replace Opus.',
    about: 'Fast and capable, half the price of Opus. For light everyday work with a clear path: routine questions, short drafts, sorting or pulling out facts, a small well-defined change.',
    efforts: {
      low: 'Chat, writing content, sorting, pulling out facts, search. On long tasks it is more likely to stop early or skip checking its work.',
      medium: 'The maker\'s starting point for agentic coding and work with several tool steps.',
      high: 'Harder multi-step work, such as working through screens or a difficult change.',
      xhigh: 'Only for work where a quality gain at this level was measured, such as reading dense technical drawings with tools.',
      max: 'Only for work where a quality gain at this level was measured.',
    },
  },
  'claude-opus-5-5': {
    price: 20,
    reviews: 'Praised for writing, project work and catching bugs other models miss. Can get absorbed in extras or be confidently wrong. Users report that more effort does not reliably find more, and that the top level overthinks.',
    about: 'Strong at reasoning and judgment, twice the price of Sonnet and half the price of Fable. For real work that needs thought: investigating, planning, debugging, multi-step changes, advice, careful writing.',
    efforts: {
      low: 'Clear, well-described work and quick replies inside a bigger job. Comes close to the previous Opus at high on several coding tests, at much lower cost.',
      medium: 'The maker\'s starting point, and right for most real work: multi-step coding in a real project, investigation, code review, documents. Beats the previous Opus at high with about half the tokens.',
      high: 'Work where medium is likely to fall short: a subtle fault with no clear cause, a design with many interacting parts, a conclusion that is costly to get wrong, or a second try after a wrong answer.',
      xhigh: 'The hardest long-running work, where going deeper than high clearly pays. Turns are much longer.',
      max: 'Rare: a problem where time and tokens do not matter and everything else fell short.',
    },
  },
  'claude-fable-5-2': {
    price: 40,
    reviews: 'Testers see little difference from Opus on everyday coding and a clear one on the hardest work. Slow, and uses many tokens.',
    about: 'The most capable model, twice the price of Opus, and it uses up the allowance much faster. For the most demanding reasoning and long unattended projects that Opus would struggle with.',
    efforts: {
      low: 'Quick back-and-forth and well-specified tasks.',
      medium: 'Interactive coding, chat and everyday knowledge work.',
      high: 'The maker\'s starting point: hard coding, research, agentic work and long unattended runs. Most of the gain arrives by this level.',
      xhigh: 'Only the hardest long-running coding and agentic work; slightly better results for many more tokens.',
      max: 'The rare open-ended problem, such as scientific discovery or mathematics, where time and tokens do not matter.',
    },
  },
  'gpt-5.6-sol': { about: 'The strongest GPT-5.6 model.', reviews: 'Praised for coding, maths and using a computer. Sometimes goes beyond what was asked.', price: 30, efforts: GPT_EFFORTS },
  'gpt-5.6-terra': { about: 'The middle GPT-5.6 model.', reviews: 'Few independent reviews; some users saw it repeat itself or lose track of details.', price: 12, efforts: GPT_EFFORTS },
  'gpt-5.6-luna': { about: 'The efficient GPT-5.6 model, for high-volume work.', reviews: 'Few independent reviews.', price: 1.2, efforts: GPT_EFFORTS },
  'gpt-6-3-astra': {
    price: 40,
    about: 'OpenAI\'s strongest model, for the toughest work: hard coding, research and long multi-step jobs. Uses few tokens for its strength.',
    reviews: 'Called quick, token-efficient and a more diligent coder than the version before it. Some testers report wrong facts stated with confidence.',
    efforts: GPT_EFFORTS,
  },
  'gpt-6-2-sol': {
    price: 10,
    about: 'OpenAI\'s everyday model, at a quarter of the price of Astra.',
    reviews: 'Liked for its price. Users complain that it over-builds code and adds things nobody asked for; they rate it well below its test results.',
    efforts: GPT_EFFORTS,
  },
  'gpt-6-1-terra': {
    price: 5,
    about: 'OpenAI\'s cheaper model, pitched for reading images, precise computer use and clear, natural writing.',
    reviews: 'Few independent reviews.',
    efforts: GPT_EFFORTS,
  },
  'gemini-4-neon': {
    price: 15,
    about: 'Google\'s strong and fairly fast model for coding, tool work and reasoning.',
    reviews: 'Reviewers like it for getting through a lot of checkable work, and prefer Carbon for planning and hard debugging.',
    efforts: {
      low: 'Fast chat and quick, simple work.',
      medium: 'Interactive coding and everyday tool work.',
      high: 'The maker\'s default, right for most complex work.',
      xhigh: 'Only hard, multi-step problems where high falls short. Uses far more tokens and time.',
    },
  },
  'gemini-4-carbon': {
    price: 10,
    about: 'Google\'s deep-thinking model. Slow: it thinks for minutes even on ordinary work.',
    reviews: 'Reviewers like it for planning, hard debugging and multi-step work where mistakes are costly.',
    efforts: {
      low: 'The shortest thinking it offers; still slow.',
      medium: 'Work that needs planning or several steps.',
      high: 'The hardest planning and debugging.',
    },
  },
  'gemini-4-hydrogen': {
    price: 7.5,
    about: 'Google\'s fast, lower-cost model for everyday coding and agentic work.',
    reviews: 'No substantial independent user reviews yet. Reviewers note weaker command-line and desktop work.',
    efforts: {
      low: 'Fast chat and quick, simple work. Fewest tokens, still capable on agentic tasks.',
      medium: 'Interactive coding, responsive chat and quick tool calls.',
      high: 'The maker\'s default for most tasks: complex coding, agentic work, tool use and knowledge work.',
      xhigh: 'Only hard, multi-step coding and agentic problems where high falls short. On simple work it overthinks.',
    },
  },
  'swe-2-1': {
    about: 'Cognition\'s coding model.',
    benchmarks: 'Only the maker has tested it.',
    reviews: 'Almost no independent user reviews yet.',
    efforts: {
      low: 'Least thinking: simple, clear tasks.',
      medium: 'The maker\'s default: ordinary work.',
      high: 'More thinking: tasks that need planning or wide reading of a project.',
      xhigh: 'Much more thinking: hard, long tasks.',
      max: 'Most thinking: only the hardest tasks.',
    },
  },
  'deepseek-flash': {
    price: 1.2,
    about: 'DeepSeek V4.1 Flash on DeepSeek API credits (text + image, 1M context, peak $0.30 in / $1.20 out per 1M, half off-peak), with live phone control and tool-use smoke test success.',
    reviews: 'Live phone control and tool-use smoke test success.',
    efforts: {
      low: 'Quick, clear work: a short answer, a lookup, a small edit.',
      high: 'Hard work: difficult debugging, careful review, planning with many parts.',
      max: 'Rare: the hardest problems, where time does not matter.',
    },
  },
  'deepseek-v4-pro': {
    price: 3.96,
    about: 'DeepSeek V4 Pro on DeepSeek API credits (text only, no image input).',
    reviews: 'No independent reviews wired yet.',
    efforts: {
      high: 'Hard work: difficult debugging, careful review, planning with many parts.',
      max: 'Rare: the hardest problems, where time does not matter.',
    },
  },
};

/** What a model and each of its effort levels are for: the shipped seed, then
 *  the researched layer, then the overlay, merged level by level (an empty text
 *  removes a level). undefined = no guide, so the score rules keep the model. */
export function modelGuide(id: string, deps: ModelResolutionDeps | undefined): ModelGuide | undefined {
  const efforts: Record<string, string> = {};
  const texts: { about?: string; benchmarks?: string; reviews?: string } = {};
  let price: number | undefined;
  for (const g of [SHIPPED_MODEL_GUIDES[id], deps?.researchedGuides?.[id], deps?.runtime?.models?.[id]?.guide]) {
    if (!g || typeof g !== 'object') continue;
    for (const k of ['about', 'benchmarks', 'reviews'] as const) if (typeof g[k] === 'string' && g[k].trim() !== '') texts[k] = g[k];
    if (typeof g.price === 'number' && Number.isFinite(g.price)) price = g.price;
    for (const [level, what] of Object.entries(g.efforts ?? {})) if (typeof what === 'string') efforts[level] = what;
  }
  for (const level of Object.keys(efforts)) if (efforts[level].trim() === '') delete efforts[level];
  return Object.keys(efforts).length > 0 ? { ...texts, ...(price !== undefined ? { price } : {}), efforts } : undefined;
}
