// The routing core, kept free of `$` so tests drive it directly: one request
// to Jev that asks whether each tier at each effort can do the work.

import { DEFAULT_EFFORT_LEVELS, DEFAULT_MODEL_CRITERIA, feasibleQuestion, type Questions } from './questions'
import { EFFORTS, FAMILIES, monotonic, type Effort, type Feasible } from './model'
import type { RoutingFacts } from './awareness'

export type RouteConfig = {
  model: string
  // Model families to ask Jev about; none, and nothing is asked.
  modelFamilies: readonly string[]
  modelDescriptions?: Record<string, string>
  // The effort level descriptions; absent, the defaults.
  effortLevels?: Readonly<Record<Effort, string>>
  // The wording of each feasibility question; absent, the default.
  feasibleTemplate?: string
  recentContext?: string
  routingContext?: RoutingFacts
  // Raise a bigger tier to a smaller one's rating (default); false keeps Jev's ratings as given.
  monotonic?: boolean
}

// One HTTP exchange with Jev; `send` resolves or throws, never hangs past the
// caller's deadline (the caller races it).
export type Send = (body: string) => Promise<{ status: number; text: string }>

export type CallRecord = {
  step: 'feasibility'
  status: number
  ms: number
  model?: string
  inputTokens?: number
  outputTokens?: number
}

export type RouteResult = {
  // judged: Jev answered; not-asked: no tier to ask about; error: Jev could not be used.
  outcome: 'judged' | 'not-asked' | 'error'
  reason?: string
  // Jev's judgment, per tier and effort, that the pair can complete the work (0 to 1),
  // with a bigger tier never below a smaller one.
  feasible?: Feasible
  // What Jev answered, when raising a bigger tier to a smaller one's level changed it.
  feasibleRaw?: Feasible
  calls: CallRecord[]
}

type NoulAnswer = { type: 'noul'; noul: number }
type ChoiceAnswer = {
  type: 'choice'
  choice: string
  probabilities: Record<string, number>
  confidence: number
}
type ScoreAnswer = { type: 'score'; score: number; confidence: number; probabilities?: Record<string, number> }
type JevResponse = {
  model?: string
  answers: Record<string, NoulAnswer | ChoiceAnswer | ScoreAnswer>
  usage?: { input_tokens?: number; output_tokens?: number }
}

export class JevError extends Error {
  constructor(
    readonly kind: 'http' | 'parse' | 'timeout' | 'network',
    readonly status?: number,
  ) {
    super(status === undefined ? `jev ${kind}` : `jev ${kind} ${status}`)
  }
}

export const feasibilityBody = (request: string, config: RouteConfig) => {
  const questions: Questions = {}
  // Every tier at every effort, so even one routable tier has an effort to pick.
  for (const family of config.modelFamilies) {
    const description = config.modelDescriptions?.[family] ?? DEFAULT_MODEL_CRITERIA[family] ?? family
    for (const effort of EFFORTS) {
      questions[`feasible::${family}::${effort}`] = feasibleQuestion(family, description, effort, (config.effortLevels ?? DEFAULT_EFFORT_LEVELS)[effort], config.feasibleTemplate)
    }
  }
  const state = { request, recent_context: config.recentContext ?? '', ...(config.routingContext ? { routing_context: config.routingContext } : {}) }
  return { state, model: config.model, questions }
}

const ask = async (send: Send, now: () => Promise<number>, body: unknown, calls: CallRecord[]): Promise<JevResponse> => {
  const started = await now()
  const res = await send(JSON.stringify(body))
  const record: CallRecord = { step: 'feasibility', status: res.status, ms: (await now()) - started }
  calls.push(record)
  if (res.status < 200 || res.status >= 300) throw new JevError('http', res.status)
  let parsed: JevResponse
  try {
    parsed = JSON.parse(res.text) as JevResponse
  } catch {
    throw new JevError('parse', res.status)
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.answers !== 'object') {
    throw new JevError('parse', res.status)
  }
  record.model = parsed.model
  record.inputTokens = parsed.usage?.input_tokens
  record.outputTokens = parsed.usage?.output_tokens
  return parsed
}

const round3 = (n: number) => Math.round(n * 1000) / 1000

// A malformed answer is dropped, never an error.
export const feasibleFrom = (r: JevResponse, monotonicTiers = true): Pick<RouteResult, 'feasible' | 'feasibleRaw'> => {
  const out: Pick<RouteResult, 'feasible' | 'feasibleRaw'> = {}
  const boundedNoul = (id: string) => {
    const a = r.answers[id]
    return a?.type === 'noul' && Number.isFinite(a.noul) && a.noul >= 0 && a.noul <= 1 ? a.noul : undefined
  }
  const feasible: Feasible = {}
  for (const family of FAMILIES) {
    const levels: Partial<Record<Effort, number>> = {}
    for (const effort of EFFORTS) {
      const value = boundedNoul(`feasible::${family}::${effort}`)
      if (value !== undefined) levels[effort] = round3(value)
    }
    if (Object.keys(levels).length > 0) feasible[family] = levels
  }
  if (Object.keys(feasible).length > 0) {
    out.feasible = monotonicTiers ? monotonic(feasible) : feasible
    if (JSON.stringify(out.feasible) !== JSON.stringify(feasible)) out.feasibleRaw = feasible
  }
  return out
}

export const route = async (request: string, config: RouteConfig, send: Send, now: () => Promise<number>): Promise<RouteResult> => {
  const calls: CallRecord[] = []
  if (config.modelFamilies.length === 0) return { outcome: 'not-asked', reason: 'no-routable-model', calls }
  try {
    const answer = await ask(send, now, feasibilityBody(request, config), calls)
    return { outcome: 'judged', calls, ...feasibleFrom(answer, config.monotonic !== false) }
  } catch (err) {
    return { outcome: 'error', reason: err instanceof JevError ? err.message : 'jev failure', calls }
  }
}
