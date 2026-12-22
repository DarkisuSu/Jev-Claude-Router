// Every Jev question and routing constant lives here, as the TypeSafe skill
// advises, so thresholds and wording are tuned in one place.

import type { Effort } from './model'

export const ENDPOINT = 'https://api.typesafe.ai/v1/systemone'

// A Choice takes at most 255 options.
export const MAX_CHOICE_OPTIONS = 255

export type Question =
  | { type: 'noul'; instructions: string; criteria?: { true: string; false: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string | null> }
  | { type: 'score'; instructions: string; criteria: string[] }

export type Questions = Record<string, Question>

// What each tier can do, as Jev is told. The criteria describe the work, never
// "hard means opus": Jev judges fit. Refreshed descriptions replace these (see facts.ts).
export const DEFAULT_MODEL_CRITERIA: Record<string, string> = {
  haiku:
    'The smallest, fastest tier. It handles quick, well-bounded work: precisely described edits, mechanical changes (renaming, formatting), short factual answers, a lookup, or running a known command. It struggles when the request is vague or needs sustained judgment, wide context or many interacting parts.',
  sonnet:
    'A strong generalist, and the cheaper choice for routine work. It can do everything the smaller tier can, and everyday engineering: implementing or fixing a feature across several files, writing tests, reviewing a change, explaining a codebase, or following a documented workflow. It may fall short on subtle bugs, unfamiliar domains, architecture decisions or ambiguous requests.',
  opus:
    'The expert, with deep experience in problems like these. It can do everything the smaller tiers can, and also work where judgment dominates: subtle bugs across many interacting parts, unfamiliar domains, architecture and other ambiguous or high-stakes decisions, security-sensitive changes, long multi-step plans. Anything a smaller tier can complete, it can complete too.',
  fable:
    'The most capable tier and the most expensive per token: a specialist that has seen problems almost no one else has. It is for work the smaller tiers cannot finish at any effort: the hardest multi-step problems, deep unfamiliar domains, designs and debugging where the other tiers have tried and failed. It can do everything the smaller tiers can, but routine work does not need it.',
}

// What each effort gives the model, low to high: how thorough it is, not how capable.
// Effort covers all the work, not only the thinking: the files read, the checking, and
// how far it goes through a multi-step task before it checks in. The person can rewrite
// them with /jev-model set.
export const DEFAULT_EFFORT_LEVELS: Readonly<Record<Effort, string>> = {
  low: 'Little deliberate reasoning and little checking: it does the task as stated, and when context is missing it tends to ask rather than work it out alone. Enough when the path is clear and the task is well specified.',
  medium: 'Moderate thoroughness: it reads what it needs, weighs what it finds and checks the obvious risks before reporting. Often the default level.',
  high: 'Thorough: it reads more of the code around the task, runs tests or other checks and double-checks its work before it reports back.',
  xhigh: 'Deeper than high: it works hard problems through step by step, tests its own conclusions and goes back over them before it reports back.',
  max: 'The most thorough the model offers: it reads and verifies exhaustively. For work where a miss is costly and time and tokens are no object.',
}

// Feasibility, one tier at one effort at a time and apart from cost: the
// router takes the cheapest pair Jev judges able to complete the work. The
// wording is a template with four placeholders so a refresh can adjust it
// (facts.ts checks that only these appear).
export const TEMPLATE_PLACEHOLDERS = ['family', 'effort', 'description', 'effortDescription'] as const
export const DEFAULT_FEASIBLE_TEMPLATE =
  'Can the {family} tier at {effort} effort reliably complete the latest `request` (judge it as `routing_context.judging` says; use `recent_context` for a follow-up; `routing_context.previous_attempt` notes failures this turn; `routing_context.context` gives the conversation size and what each tier is known to hold; `routing_context.work`, when present, summarizes recent tool activity, failures and uncommitted changes and may show `work.code_outline` (what each file lately read or edited is for, and its signatures) and short `work.code_snippets` of the latest edits and failures, the gist of the code at hand; all of it may belong to an earlier task)? Judge ability alone, not cost: whether this tier at this effort can complete the work correctly. A more capable tier can do everything a less capable one can, so never rate a tier lower for being more than the work needs. The tier: {description} At {effort} effort: {effortDescription}'

export const renderTemplate = (template: string, values: Record<(typeof TEMPLATE_PLACEHOLDERS)[number], string>) =>
  template.replace(/\{(family|effort|description|effortDescription)\}/g, (_, key: (typeof TEMPLATE_PLACEHOLDERS)[number]) => values[key])

export const feasibleQuestion = (family: string, description: string, effort: string, effortDescription: string, template = DEFAULT_FEASIBLE_TEMPLATE): Question => ({
  type: 'noul',
  instructions: renderTemplate(template, { family, effort, description, effortDescription }),
  criteria: {
    true: 'It would complete the work correctly without needing a stronger tier or more effort.',
    false: 'It is likely to fail, need retries, or make a costly mistake on this work.',
  },
})
