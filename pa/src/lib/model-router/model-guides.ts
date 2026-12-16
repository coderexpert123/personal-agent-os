// What each model is for, and what each of its effort levels is for (operator,
// 2026-12-16, vi-2c3f28927205: "the routing brain should be able to use all the
// efforts across all models, and make an intelligent judgment based on the
// metadata of those models").
//
// Data only. `run-level.ts` turns a guide into the options the routing brain
// chooses from, so a model with a guide can be picked at every level named here
// and a model without one keeps the score rules. Lookup (`modelGuide` in
// model-resolution.ts): the capabilities overlay's `guide`, then the daily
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
// `benchmarks`: artificialanalysis.ai Intelligence Index v5.0.2 at the model's
// top level, and benchlm.ai's overall score (both 2026-12-15/16), one scale
// for all of them; SWE-2.1 is on neither, so its line is the maker's own figure.
// `reviews`: CodeRabbit (Opus 5.5, Sonnet 5.5, GPT-5.6), Every's Vibe Check and
// Zvi Mowshowitz's reaction round-up (Opus 5.5), The New Stack (Fable 5.2,
// GPT-5.6 Sol, SWE-2.1), layer3labs and deeplearning.ai (Haiku 5.5). A model
// with no real user reviews says so. The daily research refreshes both.

export interface ModelGuide {
  /** What the model is for and what it costs against its siblings. */
  about?: string;
  /** Published test results, on scales the siblings share. */
  benchmarks?: string;
  /** What independent users and reviewers report. */
  reviews?: string;
  /** Output price in USD per million tokens: the order from light to strong
   *  among one worker's models. Absent = the order is unknown. */
  price?: number;
  /** Effort level -> what that level is for on THIS model. */
  efforts: Record<string, string>;
}

const GPT_EFFORTS: Readonly<Record<string, string>> = {
  low: 'Data analysis, drafting, straightforward coding, chat and support work, with a small wait.',
  medium: 'The maker\'s starting point for most work: planning, judgment, agentic coding, research, spreadsheets and slides.',
  high: 'Hard reasoning, complex debugging, deep planning and high-value work where quality matters more than time.',
  xhigh: 'Deep research, security and code review, and long agentic runs, only where the extra time and cost clearly pay.',
  max: 'Only the most complex, quality-first tasks.',
};

export const SHIPPED_MODEL_GUIDES: Readonly<Record<string, ModelGuide>> = {
  'claude-haiku-5-5': {
    price: 0.5,
    benchmarks: 'Intelligence index 37 (Sonnet 55, Opus 59, Fable 65). Overall score 63 of 100. Widest gap to Sonnet is in command-line coding tasks, 39% against 71%.',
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
    benchmarks: 'Intelligence index 55 (Haiku 37, Opus 59, Fable 65). Overall score 77 of 100, fifth of all models in coding.',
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
    benchmarks: 'Intelligence index 59 (Sonnet 55, Fable 65). Overall score 82 of 100, fourth of all models in coding.',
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
    benchmarks: 'Intelligence index 65 (Opus 59, Sonnet 55), the highest of these. Overall score 93 of 100, first of all models in coding.',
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
  'gpt-5.6-sol': { about: 'The strongest GPT-5.6 model.', benchmarks: 'Overall score 74 of 100.', reviews: 'Praised for coding, maths and using a computer. Sometimes goes beyond what was asked.', price: 30, efforts: GPT_EFFORTS },
  'gpt-5.6-terra': { about: 'The middle GPT-5.6 model.', benchmarks: 'Overall score 66 of 100.', reviews: 'Few independent reviews; some users saw it repeat itself or lose track of details.', price: 12, efforts: GPT_EFFORTS },
  'gpt-5.6-luna': { about: 'The efficient GPT-5.6 model, for high-volume work.', benchmarks: 'Overall score 61 of 100; near the bottom of its group in head-to-head coding votes.', reviews: 'Few independent reviews.', price: 1.2, efforts: GPT_EFFORTS },
  'gemini-4-hydrogen': {
    price: 7.5,
    about: 'Google\'s fast, lower-cost model for everyday coding and agentic work.',
    benchmarks: 'Intelligence index 54 at its top level. Overall score 79 of 100.',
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
    benchmarks: 'Only the maker\'s own figures so far: 50% on a command-line coding test, behind Opus.',
    reviews: 'Almost no independent user reviews yet.',
    efforts: {
      low: 'Least thinking: simple, clear tasks.',
      medium: 'The maker\'s default: ordinary work.',
      high: 'More thinking: tasks that need planning or wide reading of a project.',
      xhigh: 'Much more thinking: hard, long tasks.',
      max: 'Most thinking: only the hardest tasks.',
    },
  },
};
