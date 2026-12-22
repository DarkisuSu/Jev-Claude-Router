import type { EngineInterface, PluginOptions, PromptOrigin, Register } from 'claude-code'

import {
  availableFrom,
  decide,
  EFFORTS,
  FAMILIES,
  isEffort,
  familyOf,
  learn,
  noteContext,
  planStep,
  type Available,
  type Caps,
  type Decision,
  type Fallback,
  type Family,
  type RoutingMode,
  type Plan,
  type Step,
  type Effort,
} from './model'
import { horizonFor, learnOutput, median, normalizeStats, outputSummary, pairCost, type OutputStats } from './cost'
import { ENDPOINT } from './questions'
import { PRICING_AS_OF, cacheAdvice, cacheEvidence, hasPrice, knownPriceIds, observeUsage, resetCache, setStoredPrices, withContext, type CacheState, type CacheAdvice, type UsageLike } from './cache'
import { SHARED, parseSetting, settingValue, sharedConfig, userSet } from './settings'
import { FACTS_KEY, REFRESH_COMMAND, applyItems, checkInput, describeItems, diffText, emptyFacts, factValues, normalizeFacts, priceLayer, reminderFor, rollback, userPrice, type Facts, type Input } from './facts'
import { MODEL_FACTS_DESCRIPTION, MODEL_FACTS_SCHEMA, SHOW_FACTS_DESCRIPTION, SHOW_FACTS_SCHEMA } from './facts-tool'
import { JevError, route, type RouteResult, type Send } from './router'
import { EMPTY_ATTEMPT, STATE_CHAR_BUDGET, STATE_RESERVE, recentContext, routingFacts, scrubText, type AttemptFacts } from './awareness'
import { codeOutline } from './outline'
import { codeSnippets, composeWork, parseGit, workFacts, type GitFacts } from './work'
import { DECISION_TOOL, DECISION_DESCRIPTION, DECISION_SCHEMA, decisionText, prepareDecision, evaluateDecision } from './decisions'

const LOG_DIR_NAME = 'jev-router-jev-local'
const KEPT_TURNS = 20
const CAPS_KEY = 'caps'
// Average output per main request at each effort (numbers only), across sessions.
const OUTPUTS_KEY = 'outputs'
// Main requests per turn of the latest turns (numbers only), across sessions.
const TURNLEN_KEY = 'turnlen'
const CODE_NOTICE_KEY = 'code-notice-shown'
const KEPT_TURN_LENGTHS = 20
const PROBE_TEXT = 'Reply with exactly: OK'
// A routed request that fails goes back to the probe at most this many times
// before the fallback model carries on.
const MAX_REPROBES = 2
// How often a waiting message looks at whether the probes have finished.
const PROBE_POLL_MS = 250
// A family that was probed and has not taught its id is not probed again for this long (when other
// families are routable): a model that cannot answer here would otherwise hold every session's first
// message for the whole wait.
const PROBETRIED_KEY = 'probe-tried'
const PROBE_RETRY_MS = 24 * 3600000
// A model id no account has: the probe's check that a failed request can be
// sent again on the session's own model.
const PROBE_BAD_MODEL = 'jev-router-probe-no-such-model'

type Config = {
  key: string
  enabled: boolean
  decisionRouting: boolean
  chatNotice: boolean
  workSummary: boolean
  codeSnippets: boolean
  probeWaitMs: number
  decisionConfidence: number
  model: string
  timeoutMs: number
  maxPromptChars: number
  routing: RoutingMode
  fallback: Fallback
  feasibleThreshold: number
  autoProbe: boolean
  tierMonotonic: boolean
  effortLevels: Record<Effort, string>
  modelDescriptions: Record<string, string>
  feasibleTemplate: string
  refreshReminder: boolean
  factsStaleDays: number
  cache: ReturnType<typeof sharedConfig>['cache']
  cost: ReturnType<typeof sharedConfig>['cost']
  awareness: ReturnType<typeof sharedConfig>['awareness']
  resetRequested: boolean
  writeLog: boolean
}

const num = (v: unknown, fallback: number, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback

export const readConfig = (o: PluginOptions): Config => ({
  key: typeof o.typesafe_api_key === 'string' ? o.typesafe_api_key.trim() : '',
  enabled: o.enabled !== false,
  resetRequested: o.reset_to_defaults === true,
  writeLog: o.write_log === true,
  ...sharedConfig(o),
  model: 'jev-latest',
  timeoutMs: 9000,
  maxPromptChars: 4000,
  routing: o.model_routing === 'on' ? 'on' : o.model_routing === 'off' ? 'off' : 'dry-run',
  fallback: o.fallback_model === 'haiku' || o.fallback_model === 'sonnet' || o.fallback_model === 'opus' ? o.fallback_model : 'session',
})

// Settings kept off the settings page (they are rarely changed) and set with
// /jev-model set. They live in $.store, apart from the plugin's userConfig.
const HIDDEN_KEY = 'advanced'
type HiddenSpec = { kind: 'number' | 'text'; min?: number; max?: number; chars?: number; what: string }
const HIDDEN: Record<string, HiddenSpec> = {
  jev_model: { kind: 'text', chars: 64, what: 'TypeSafe model id sent with each request' },
  timeout_ms: { kind: 'number', min: 1000, max: 9000, what: 'total time the Jev request may take before the prompt goes on unrouted' },
  max_prompt_chars: { kind: 'number', min: 200, max: 20000, what: 'only the first N characters of a prompt are sent to Jev' },
}

const BASE = readConfig({})

const hiddenDefault = (name: string): string | number => {
  switch (name) {
    case 'jev_model': return BASE.model
    case 'timeout_ms': return BASE.timeoutMs
    default: return BASE.maxPromptChars
  }
}

// A value stored out of range or of the wrong kind is ignored, so a bad
// store never breaks routing.
function applyHidden(c: Config, h: Record<string, unknown>) {
  c.model = typeof h.jev_model === 'string' && h.jev_model.trim() ? h.jev_model.trim().slice(0, 64) : BASE.model
  c.timeoutMs = num(h.timeout_ms, BASE.timeoutMs, 1000, 9000)
  c.maxPromptChars = Math.floor(num(h.max_prompt_chars, BASE.maxPromptChars, 200, 20000))
  Object.assign(c, sharedConfig(S.options, h, factValues(S.facts)))
}

// Prompts a person sent; deliveries, notifications and triggers are skipped.
const ROUTED_ORIGINS = new Set(['composer', 'sdk', 'bridge', 'unclassified', 'auto-continuation'])

// The engine stamps every prompt it queues; an unstamped one (a test harness)
// is routed like a person's.
const isRoutedOrigin = (origin: PromptOrigin | undefined) =>
  origin === undefined ||
  ROUTED_ORIGINS.has(origin.kind) ||
  (origin.kind === 'plugin' && 'asUser' in origin && origin.asUser === true)

const isOwnPlugin = (origin: PromptOrigin | undefined, name: string) =>
  origin?.kind === 'plugin' && 'name' in origin && origin.name === name && !('asUser' in origin && origin.asUser)

const sha256Prefix = async (text: string) => {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    return [...new Uint8Array(digest)].slice(0, 6).map(b => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return undefined
  }
}

type Probe = { kind: 'retry' }

const EMPTY: Available = { models: {}, source: 'not-read', raw: [] }

// Module memory is this session's own (each conversation runs its own
// process): decisions never go to $.store, which every session shares.
const S: {
  config: Config
  // What a refresh stored (prices, descriptions, question wording) and the person set; see facts.ts.
  facts: Facts
  // The refresh reminder shows at most once per session.
  reminded: boolean
  // Models whose price was announced as an estimate, once each.
  estimated: Set<string>
  // The latest clock reading, for the status page (which is not async).
  now: number
  // Settings from versions before 0.8.0 still stored, which are ignored.
  legacy: string[]
  // The model line of the latest message, for the status line.
  chosenModel: string
  writes: Promise<void>
  roundSeq: number
  available: Available
  caps?: Caps
  version: string
  nextDecision?: Decision
  turnDecisions: Map<string, Decision>
  turnSteps: Map<string, Record<string, unknown>>
  hidden: Record<string, unknown>
  hiddenLoaded: boolean
  probeQueue: Probe[]
  pendingProbe?: Probe
  // Probe subagents started (by agent id), whose replies are kept out of the
  // conversation, and the families probed automatically in this load.
  probeAgents: Set<string>
  autoProbed: Set<Family>
  probeTried: Record<string, number>
  turnProbes: Map<string, Probe>
  failed: Set<Family>
  lastStep?: Record<string, unknown>
  subscription?: boolean
  options: PluginOptions
  cache: CacheState
  turnPlans: Map<string, { plan: Plan; advice?: CacheAdvice }>
  // Context windows Claude Code reported, for the session model only.
  windows: Partial<Record<Family, number>>
  outputs: OutputStats
  turnLengths: number[]
  // Main requests so far in each running turn.
  stepCounts: Map<string, number>
  executed?: { model: string; effort?: string | number }
  attempts: Map<string, AttemptFacts>
  lastAttempt?: AttemptFacts
  mainTurn?: string
} = {
  config: readConfig({}),
  writes: Promise.resolve(),
  roundSeq: 0,
  available: EMPTY,
  version: '',
  turnDecisions: new Map(),
  turnSteps: new Map(),
  hidden: {},
  hiddenLoaded: false,
  probeQueue: [],
  facts: emptyFacts(),
  reminded: false,
  estimated: new Set(),
  now: Date.now(),
  legacy: [],
  chosenModel: '',
  probeAgents: new Set(),
  autoProbed: new Set(),
  probeTried: {},
  turnProbes: new Map(),
  failed: new Set(),
  options: {},
  cache: {},
  turnPlans: new Map(),
  windows: {},
  outputs: {},
  turnLengths: [],
  stepCounts: new Map(),
  attempts: new Map(),
}

// Conversation facts never go to $.store. session.end fires on clear/resume;
// the id check also covers hosts that replace a conversation without reloading.
function clearConversation(why: string, sessionId?: string) {
  S.cache = resetCache(S.cache, why, sessionId)
  S.nextDecision = undefined
  S.pendingProbe = undefined
  S.probeQueue = []
  S.turnDecisions.clear()
  S.turnSteps.clear()
  S.turnPlans.clear()
  S.turnProbes.clear()
  S.failed.clear()
  S.lastStep = undefined
  S.executed = undefined
  S.attempts.clear()
  S.lastAttempt = undefined
  S.mainTurn = undefined
}

async function checkSession($: EngineInterface) {
  const id = await $.session.id()
  if (S.cache.sessionId && S.cache.sessionId !== id) clearConversation('different-session', id)
  else S.cache = { ...S.cache, sessionId: id }
}

async function readContext($: EngineInterface) {
  let window: number | undefined
  try {
    const usage = await $.session.usage()
    S.cache = withContext(S.cache, usage.context.tokens)
    S.subscription = usage.rateLimits.length > 0
    window = usage.context.window
  } catch {
    S.cache = withContext(S.cache, undefined)
  }
  // The reported window is the session model's; a failure here costs only it.
  try {
    const family = familyOf(await $.session.model())
    if (family && typeof window === 'number' && Number.isFinite(window) && window > 0) S.windows = { ...S.windows, [family]: window }
  } catch {
    // No window known.
  }
}

async function recordStep($: EngineInterface, usage: UsageLike | null | undefined, sent: { model: string; effort?: string | number }, requestAt: number, entry: Record<string, unknown>) {
  S.cache = observeUsage(S.cache, usage, sent, requestAt)
  S.executed = usage?.model ? { model: usage.model, effort: usage.model === sent.model ? sent.effort : undefined } : undefined
  entry.observed_usage = usage ? { model: usage.model, input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cache_read_input_tokens: usage.cache_read_input_tokens, cache_creation_input_tokens: usage.cache_creation_input_tokens } : null
  entry.request_started_at = requestAt
  entry.answered_by = usage?.model
  entry.effort_source = 'requested-not-confirmed'
  const turnId = String(entry.turn_id)
  const previous = S.attempts.get(turnId) ?? { ...EMPTY_ATTEMPT }
  const facts: AttemptFacts = { ...previous, modelRequestFailed: previous.modelRequestFailed || String(entry.fallback ?? '').startsWith('routed-request-failed') }
  S.attempts.set(turnId, facts)
  S.lastAttempt = facts
  entry.attempt_facts = facts
  if (usage?.model) await learnStep($, { model: usage.model, effort: usage.model === sent.model ? sent.effort : undefined }, usage.model === sent.model, 'main-step')
  if (usage?.model) await noteContextSeen($, usage.model, usage)
  if (entry.type === 'step') {
    const turn = String(entry.turn_id)
    S.stepCounts.set(turn, (S.stepCounts.get(turn) ?? 0) + 1)
    while (S.stepCounts.size > 50) {
      const oldest = S.stepCounts.keys().next().value
      if (oldest === undefined) break
      S.stepCounts.delete(oldest)
    }
  }
  if (entry.type === 'step' && usage?.model === sent.model) {
    const outputs = learnOutput(S.outputs, sent.effort, usage.output_tokens)
    if (outputs) {
      S.outputs = outputs
      try {
        await $.store.set(OUTPUTS_KEY, outputs)
      } catch {
        // Kept for this session only.
      }
    }
  }
  S.lastStep = entry
  S.turnSteps.set(String(entry.turn_id), entry)
  await log($, entry)
}

async function logFile($: EngineInterface) {
  const dir = await logDirectory($)
  if (!dir) return undefined
  const day = new Date(await $.clock.now()).toISOString().slice(0, 10)
  return `${dir}/${day}.jsonl`
}

async function logDirectory($: EngineInterface) {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (!home) return undefined
  return `${home.replace(/\\/g, '/').replace(/\/+$/, '')}/.claude/plugins/data/${LOG_DIR_NAME}/logs`
}

async function listLogFiles($: EngineInterface): Promise<{ directory?: string; files: string[]; available: boolean }> {
  const directory = await logDirectory($)
  if (!directory) return { files: [], available: false }
  try {
    if (!(await $.fs.exists(directory))) return { directory, files: [], available: true }
    const entries = await $.fs.list(directory)
    const files = entries
      .filter(entry => entry.kind === 'file' && /^\d{4}-\d{2}-\d{2}\.jsonl$/i.test(entry.name))
      .map(entry => `${directory}/${entry.name}`)
    return { directory, files, available: true }
  } catch {
    return { directory, files: [], available: false }
  }
}

// The filesystem facade has no unlink operation. Empty only the plugin's
// dated JSONL files; never touch adjacent plugin data or user files.
async function clearLogs($: EngineInterface, scope: 'today' | 'all') {
  let files: string[]
  try {
    await S.writes
    if (scope === 'today') {
      const file = await logFile($)
      if (!file) return { cleared: 0, failed: 1 }
      files = (await $.fs.exists(file)) ? [file] : []
    } else {
      const listed = await listLogFiles($)
      if (!listed.available) return { cleared: 0, failed: 1 }
      files = listed.files
    }
  } catch {
    return { cleared: 0, failed: 1 }
  }
  let cleared = 0
  let failed = 0
  for (const file of files) {
    try {
      await $.fs.write(file, '')
      cleared++
    } catch {
      failed++
    }
  }
  return { cleared, failed }
}

// Never the key, a header or the prompt's text: callers pass counts,
// hashes, names and scores only.
function log($: EngineInterface, entry: Record<string, unknown>) {
  // Off unless the person turned it on: nothing is written, no folder is made.
  if (!S.config.writeLog) return S.writes
  S.writes = S.writes.then(async () => {
    try {
      const file = await logFile($)
      if (!file) return
      const line = JSON.stringify({ ts: new Date(await $.clock.now()).toISOString(), ...entry })
      const before = (await $.fs.exists(file)) ? await $.fs.read(file) : ''
      await $.fs.write(file, `${before}${line}\n`)
    } catch {
      // Logging never breaks a prompt.
    }
  })
  return S.writes
}

// What git says about the working tree: branch and the size of what is
// uncommitted. Two quick reads side by side; anything that goes wrong (no
// repository, no git, too slow) is no facts.
async function gitFacts($: EngineInterface): Promise<GitFacts | undefined> {
  try {
    const run = (argv: string[]) => $.process.run(argv, { timeoutMs: 2000 })
    const [status, numstat] = await Promise.all([run(['git', 'status', '--porcelain=v1', '-b']), run(['git', 'diff', '--numstat', 'HEAD'])])
    if (status.exitCode !== 0) return undefined
    return parseGit(status.stdout, numstat.exitCode === 0 ? numstat.stdout : '')
  } catch {
    return undefined
  }
}

// Once, the first time the gist of the code goes to Jev: say so and how to stop it.
async function codeNotice($: EngineInterface) {
  const c = S.config
  if (!c.enabled || !c.key || c.routing === 'off' || !c.codeSnippets || !c.awareness.enabled) return
  try {
    if (await $.store.get(CODE_NOTICE_KEY)) return
    await $.store.set(CODE_NOTICE_KEY, true)
    const text = "jev-router: to judge the model and effort, Jev now also sees the gist of the code this conversation has touched: an outline and short snippets of files it read or edited (keys and tokens redacted, secret-looking files left out; nothing else of your project). Turn it off with 'Share the gist of the code with Jev' in this plugin's settings."
    $.ui.toast(text)
    if (c.chatNotice) await chatNotice($, text)
  } catch {
    // A notice only.
  }
}

// The models this Claude Code build offers, read from its own /config Model row.
async function refreshModels($: EngineInterface) {
  try {
    S.available = availableFrom(await $.config.list())
  } catch {
    S.available = { models: {}, source: 'config-list-failed', raw: [] }
  }
  return S.available
}

async function loadHidden($: EngineInterface) {
  try {
    S.hidden = ((await $.store.get(HIDDEN_KEY)) ?? {}) as Record<string, unknown>
  } catch {
    // Defaults stand.
  }
  applyHidden(S.config, S.hidden)
  S.hiddenLoaded = true
}

const allNames = () => [...Object.keys(SHARED), ...Object.keys(HIDDEN)].join(', ')

// Validates and saves one setting in its own home; it applies at once.
async function setHidden($: EngineInterface, name: string, raw: string | undefined) {
  if (!S.hiddenLoaded) await loadHidden($)
  const shared = SHARED[name]
  if (shared) {
    const value = settingValue(S.options, name, S.hidden)
    if (raw === undefined) return `jev-router: ${name} = ${String(value)} (default ${String(shared.default)}). Use /jev-model set ${name} <value>.`
    const parsed = parseSetting(name, raw)
    if (parsed === undefined) {
      const hint = shared.options?.join('|') ?? (shared.kind === 'text' ? '1 to 500 characters' : shared.kind === 'boolean' ? 'true|false' : `${shared.min} to ${shared.max}${shared.integer ? ', whole numbers' : ''}`)
      return `jev-router: invalid ${name}; use ${hint}. Nothing changed.`
    }
    if (shared.where === 'page') return setShared($, name, parsed)
    S.hidden = { ...S.hidden, [name]: parsed }
    await $.store.set(HIDDEN_KEY, S.hidden)
    applyHidden(S.config, S.hidden)
    return `jev-router: ${name} = ${String(parsed)} (default ${String(shared.default)}). Applied now.`
  }
  const spec = HIDDEN[name]
  if (!spec) return `jev-router: unknown setting "${name}". Settings: ${allNames()}.`
  if (raw === undefined) return `jev-router: ${name} = ${String(S.hidden[name] ?? hiddenDefault(name))} (default ${String(hiddenDefault(name))}). Use /jev-model set ${name} <value>.`
  let value: string | number
  if (spec.kind === 'number') {
    const n = Number(raw)
    if (!Number.isInteger(n) || n < (spec.min ?? 0) || n > (spec.max ?? Infinity)) {
      return `jev-router: ${name} must be a whole number between ${spec.min} and ${spec.max}; nothing changed.`
    }
    value = n
  } else {
    value = raw.trim()
    if (!value || value.length > (spec.chars ?? 500)) return `jev-router: ${name} must be 1 to ${spec.chars} characters; nothing changed.`
  }
  S.hidden = { ...S.hidden, [name]: value }
  await $.store.set(HIDDEN_KEY, S.hidden)
  applyHidden(S.config, S.hidden)
  return `jev-router: ${name} = ${String(value)} (default ${String(hiddenDefault(name))}). Applied now.`
}

async function unsetHidden($: EngineInterface, name: string) {
  if (!S.hiddenLoaded) await loadHidden($)
  const shared = SHARED[name]
  if (shared?.where === 'page') return setShared($, name, shared.default)
  if (!shared && !HIDDEN[name]) return `jev-router: unknown setting "${name}". Settings: ${allNames()}.`
  const { [name]: _gone, ...rest } = S.hidden
  S.hidden = rest
  if (Object.keys(rest).length > 0) await $.store.set(HIDDEN_KEY, rest)
  else await $.store.delete(HIDDEN_KEY)
  applyHidden(S.config, S.hidden)
  return `jev-router: ${name} is back to its default (${String(shared ? shared.default : hiddenDefault(name))}).`
}

function hiddenText() {
  const row = (name: string, value: unknown, fallback: unknown, what: string, range = '') =>
    `${name} = ${String(value)}${value === fallback ? '  [default]' : `  [changed; default ${String(fallback)}]`}\n    ${what}${range}`
  return [
    'jev-router settings. Change with /jev-model set <name> <value>, restore with /jev-model unset <name>, all with /jev-model defaults.',
    'On the settings page:',
    ...Object.entries(SHARED).filter(([, spec]) => spec.where === 'page').map(([name, spec]) => row(name, settingValue(S.options, name, S.hidden), spec.default, spec.what)),
    'Kept off the page (saved in $.store):',
    ...Object.entries(SHARED).filter(([, spec]) => spec.where === 'store').map(([name, spec]) => row(name, settingValue(S.options, name, S.hidden, factValues(S.facts)), spec.default, spec.what)),
    ...Object.entries(HIDDEN).map(([name, spec]) => row(name, S.hidden[name] ?? hiddenDefault(name), hiddenDefault(name), spec.what, spec.min !== undefined ? ` (${spec.min} to ${spec.max})` : '')),
  ].join('\n')
}

// A settings-page value, saved through /config.
async function setShared($: EngineInterface, name: string, value: string | number | boolean) {
  const rows = await $.config.list()
  const row = rows.find(r => r.key.endsWith(`.${name}`) && r.key.includes($.plugin.name))
  if (!row) return `jev-router: no /config row for ${name}; nothing changed. Reload the plugin and use its settings.`
  if (row.isLocked) return `jev-router: ${name} is locked; nothing changed.`
  await $.config.set({ key: row.key, value: value as never })
  S.options = { ...S.options, [name]: value }
  applyHidden(S.config, S.hidden)
  return `jev-router: ${name} = ${String(settingValue(S.options, name, S.hidden))}. Applied now and saved to the settings page.`
}

// Probe results hold for one Claude Code version; an update asks for a new probe.
async function loadCaps($: EngineInterface) {
  try {
    S.version = (await $.session.version()).version
    const stored = (await $.store.get(CAPS_KEY)) as Caps | undefined
    S.caps = stored && stored.version === S.version ? stored : undefined
  } catch {
    S.caps = undefined
  }
  try {
    S.outputs = normalizeStats(await $.store.get(OUTPUTS_KEY))
    const tried = await $.store.get(PROBETRIED_KEY)
    S.probeTried = tried && typeof tried === 'object' && !Array.isArray(tried) ? (tried as Record<string, number>) : {}
    const lengths = await $.store.get(TURNLEN_KEY)
    S.turnLengths = Array.isArray(lengths) ? lengths.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0).slice(-KEPT_TURN_LENGTHS) : []
  } catch {
    S.outputs = {}
    S.turnLengths = []
  }
}

// The cache settings with what this session shows: a subscription caches
// for an hour.
const horizonNow = () => horizonFor(Number(S.config.cost.horizon), S.turnLengths)
const costNow = () => ({ horizon: horizonNow().horizon, tolerance: S.config.cost.tolerance })
const cacheNow = () => ({ ...S.config.cache, breakevenTurns: horizonNow().horizon, subscription: S.subscription === true })

async function saveCaps($: EngineInterface, update: (caps: Caps) => Caps) {
  const caps = update(S.caps ?? { version: S.version, families: {} })
  S.caps = caps
  try {
    await $.store.set(CAPS_KEY, caps)
  } catch {
    // Kept for this session only.
  }
}

// Records what a step the engine resolved says about its family: the full id
// and whether it takes effort. Written only when something changed.
async function learnStep($: EngineInterface, step: { model: string; effort?: unknown }, answered: boolean, source: string) {
  if (!S.version) await loadCaps($)
  const base = S.caps ?? { version: S.version, families: {} }
  const next = learn(base, step as { model: string; effort?: string | number }, answered, source, new Date().toISOString())
  if (next) await saveCaps($, () => next)
}

// Starts one tiny background subagent on a family's alias: the engine
// resolves the alias (agent.spawn answers the full id) and the subagent's
// first step shows effort support. Its reply is kept out of the conversation.
async function probeFamily($: EngineInterface, family: Family, alias: string): Promise<{ line: string; started: boolean }> {
  try {
    const r = await $.agent.spawn({ prompt: PROBE_TEXT, description: 'jev-router model probe', model: alias })
    if (r.deny !== undefined) return { line: `${family}: refused (${r.deny})`, started: false }
    if (r.agentId) S.probeAgents.add(r.agentId)
    await learnStep($, { model: r.model }, false, 'probe-spawn')
    return {
      line: familyOf(r.model) && r.model.toLowerCase() !== family
        ? `${family}: ${alias} resolves to ${r.model}; its subagent is running`
        : `${family}: subagent started; its full id is learned from its first step`,
      started: true,
    }
  } catch (err) {
    return { line: `${family}: could not start a subagent (${err instanceof Error ? err.message.slice(0, 120) : 'error'}); switch to it once with /model instead`, started: false }
  }
}

// Fable is routed only when asked for: it is the most expensive tier and may need usage credits.
const allowed = (family: Family) => family !== 'fable' || S.config.fableRouting

const isKnown = (family: Family) => {
  const known = S.caps?.families[family]
  return Boolean(known?.id && known.ok && known.effort !== undefined)
}

// Probes, without being asked, each listed family whose id or effort support
// is not known (first use, a Claude Code update) or that the caller names (a
// routed request failed on it). Each family at most once per load.
async function autoProbe($: EngineInterface, why: string, only?: Family): Promise<Family[]> {
  if (!S.config.autoProbe || S.config.routing === 'off') return []
  if (S.available.source === 'not-read') await refreshModels($)
  if (!S.version) await loadCaps($)
  const now = await $.clock.now()
  const haveRoute = (Object.keys(S.available.models) as Family[]).some(f => allowed(f) && isKnown(f))
  // With a family to route to already, one that was tried lately and is still not learned waits.
  const lately = (family: Family) => haveRoute && S.probeTried[family] !== undefined && now - S.probeTried[family]! < PROBE_RETRY_MS
  const due = (Object.entries(S.available.models) as [Family, string][])
    .filter(([family]) => allowed(family) && (only ? family === only : !isKnown(family) && !lately(family)) && !S.autoProbed.has(family))
  if (due.length === 0) return []
  const lines: string[] = []
  const started: Family[] = []
  for (const [family, alias] of due) {
    S.autoProbed.add(family)
    S.probeTried[family] = now
    try { await $.store.set(PROBETRIED_KEY, S.probeTried) } catch { /* tried for this session only */ }
    const probed = await probeFamily($, family, alias)
    lines.push(probed.line)
    if (probed.started) started.push(family)
  }
  await log($, { type: 'probe', kind: 'auto', why, families: due.map(([f]) => f), result: lines })
  $.ui.toast(`jev-router: learning ${due.map(([f]) => f).join(', ')} (${why}; one tiny background request each)`)
  return started
}

// Holds a message until the probes it started have taught their families, or
// the wait runs out: a probe that never answers must not stall the chat.
async function waitForProbes($: EngineInterface, families: readonly Family[], waitMs: number): Promise<boolean> {
  const until = (await $.clock.now()) + waitMs
  while (!families.every(isKnown)) {
    const left = until - (await $.clock.now())
    if (left <= 0) return false
    await $.clock.sleep(Math.min(PROBE_POLL_MS, left))
  }
  return true
}

// The session's model as the full id the caps know, before a response was seen.
async function sessionStep($: EngineInterface): Promise<Step | undefined> {
  try {
    const family = familyOf(await $.session.model())
    const id = family ? S.caps?.families[family]?.id : undefined
    return id ? { model: id } : undefined
  } catch {
    return undefined
  }
}

// The tiers a decision may pick: listed by this Claude Code, not failed this
// session, and either the current one or learned (id seen answering, effort
// support known), since the engine refuses a bare alias.
const routableFamilies = (current: Step | undefined): Family[] =>
  (Object.keys(S.available.models) as Family[]).filter(family => {
    if (S.failed.has(family) || !allowed(family)) return false
    if (family === familyOf(current?.model)) return true
    const known = S.caps?.families[family]
    return Boolean(known?.id && known.ok && known.effort !== undefined)
  })

// Records the context a response came back over, as evidence of what that
// model holds (main and subagent responses alike).
async function noteContextSeen($: EngineInterface, model: string, usage: UsageLike) {
  const parts = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens]
  if (!parts.every(n => typeof n === 'number' && Number.isFinite(n))) return
  const total = (parts as number[]).reduce((a, b) => a + b, 0)
  const next = S.caps ? noteContext(S.caps, model, total) : undefined
  if (next) await saveCaps($, () => next)
}

async function clearLearnedData($: EngineInterface) {
  let removed = 0
  let failed = 0
  for (const key of [CAPS_KEY, OUTPUTS_KEY, TURNLEN_KEY, PROBETRIED_KEY]) {
    try {
      if ((await $.store.get(key)) !== undefined) {
        await $.store.delete(key)
        removed++
      }
    } catch {
      failed++
    }
  }
  // The saved-tool lists of versions before 0.8.0, which nothing reads any more.
  try {
    for (const key of (await $.store.keys()).filter(k => k === 'tools:global' || k.startsWith('tools:project:'))) {
      await $.store.delete(key)
      removed++
    }
  } catch {
    failed++
  }
  S.caps = undefined
  S.outputs = {}
  S.turnLengths = []
  S.autoProbed.clear()
  S.probeTried = {}
  S.windows = {}
  clearConversation('manual-clear')
  return { removed, failed }
}

async function localDataText($: EngineInterface) {
  const [logs, rawCaps, rawOutputs, rawTurnLengths] = await Promise.all([
    listLogFiles($), $.store.get(CAPS_KEY), $.store.get(OUTPUTS_KEY), $.store.get(TURNLEN_KEY),
  ])
  const caps = rawCaps as Caps | undefined
  const outputs = normalizeStats(rawOutputs)
  const outputSamples = Object.values(outputs).reduce((sum, rows) => sum + (rows?.length ?? 0), 0)
  const turnLengths = Array.isArray(rawTurnLengths) ? rawTurnLengths.length : 0
  const logText = logs.available ? `${logs.files.length} dated file(s)` : 'unavailable'
  return [
    'jev-router local data:',
    `logs: ${logText}`,
    `learned: ${Object.keys(caps?.families ?? {}).length} model families, ${outputSamples} output samples, ${turnLengths} turn lengths`,
    `model facts: ${Object.keys(S.facts.items).length} stored item(s); see /jev-model facts (cleared with /jev-model facts clear, not here)`,
    'Preserved separately: plugin settings and API key.',
    'Commands: /jev-log clear [today|all] · /jev-data clear logs [today|all] | learned | all',
  ].join('\n')
}

async function dataCommand($: EngineInterface, raw: string): Promise<string> {
  const args = raw.trim().split(/\s+/).filter(Boolean).map(v => v.toLowerCase())
  const usage = 'jev-router: /jev-data [status | clear logs [today|all] | clear learned | clear all]'
  if (args.length === 0 || args[0] === 'list' || args[0] === 'status') return localDataText($)
  if (args[0] !== 'clear') return usage
  const area = args[1]
  if (area === 'logs') {
    if (args.length > 3) return 'jev-router: /jev-data clear logs [today|all]'
    const scope = args[2] ?? 'all'
    if (scope !== 'today' && scope !== 'all') return 'jev-router: /jev-data clear logs [today|all]'
    const result = await clearLogs($, scope)
    return result.failed > 0
      ? `jev-router: cleared ${result.cleared} ${scope} log file(s); ${result.failed} could not be accessed.`
      : `jev-router: cleared the contents of ${result.cleared} ${scope} log file(s). Logging will continue if enabled.`
  }
  if (area === 'learned') {
    if (args.length !== 2) return 'jev-router: /jev-data clear learned'
    const result = await clearLearnedData($)
    return `jev-router: cleared ${result.removed} learned-data store(s) and this session's routing facts.${result.failed ? ` ${result.failed} store(s) could not be cleared.` : ''}`
  }
  if (area === 'all' && args.length === 2) {
    const logs = await clearLogs($, 'all')
    const learned = await clearLearnedData($)
    return `jev-router: clear all: logs ${logs.cleared} file(s)${logs.failed ? `, ${logs.failed} failed` : ''}; learned data ${learned.removed} store(s)${learned.failed ? `, ${learned.failed} failed` : ''}. Plugin settings, the API key and model facts were kept.`
  }
  return usage
}

// Why the router is doing nothing, or undefined while it works.
const inactiveReason = (config: { enabled: boolean; key: string }): string | undefined =>
  !config.enabled ? 'not working: router disabled in settings' : !config.key ? 'not working: no TypeSafe API key (set it in /plugin)' : undefined

// The status line.
function setStatus($: EngineInterface, line: string) {
  try {
    $.ui.status(`jev: ${line}`)
  } catch {
    // A host without a status line still has the conversation notice.
  }
}

// A line in the conversation that the person sees and the model never reads.
async function chatNotice($: EngineInterface, text: string) {
  try {
    await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } })
  } catch {
    // A host that refuses the row still has the status line and the log.
  }
}

function sender($: EngineInterface, deadline: number): Send {
  return async body => {
    const remaining = deadline - (await $.clock.now())
    if (remaining <= 0) throw new JevError('timeout')
    const abort = new AbortController()
    const timeout = new Promise<never>((_, reject) => {
      $.clock.sleep(remaining, { signal: abort.signal }).then(
        () => reject(new JevError('timeout')),
        () => {},
      )
    })
    const request = $.http
      .fetch(ENDPOINT, {
        method: 'POST',
        headers: { Authorization: `Bearer ${S.config.key}`, 'Content-Type': 'application/json' },
        body,
      })
      .then(
        r => ({ status: r.status, text: r.text }),
        () => {
          throw new JevError('network')
        },
      )
    try {
      return await Promise.race([request, timeout])
    } finally {
      abort.abort()
    }
  }
}

// Saves one of this plugin's userConfig fields through /config; the plugin reloads.
async function setOption($: EngineInterface, field: string, value: string | boolean) {
  const rows = await $.config.list()
  const row = rows.find(r => r.key.endsWith(`.${field}`) && r.key.includes($.plugin.name))
  if (!row) return `jev-router: no /config row for ${field} was found. Run /reload-plugins and try again, or set it in the plugin's settings.`
  await $.config.set({ key: row.key, value })
  return `jev-router: ${field} is now ${value} (saved to settings; the plugin reloads).`
}

// Settings kept when everything else goes back to its default.
const KEPT_ON_RESET = new Set(['typesafe_api_key', 'reset_to_defaults'])

// Puts every setting back to the default its manifest declares, the API key
// excepted, then turns the reset switch off. Safe to run again: a plugin
// reload part-way leaves the switch on, and the next load finishes the rest.
async function resetDefaults($: EngineInterface): Promise<string[]> {
  const manifest = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)) as {
    userConfig?: Record<string, { default?: unknown }>
  }
  const rows = await $.config.list()
  const rowOf = (field: string) => rows.find(r => r.key.endsWith(`.${field}`) && r.key.includes($.plugin.name))
  const changed: string[] = []
  for (const [field, spec] of Object.entries(manifest.userConfig ?? {})) {
    if (KEPT_ON_RESET.has(field) || spec.default === undefined) continue
    const row = rowOf(field)
    if (!row || row.value === spec.default) continue
    await $.config.set({ key: row.key, value: spec.default as never })
    changed.push(field)
  }
  for (const name of Object.keys(S.hidden)) changed.push(name)
  S.hidden = {}
  try {
    await $.store.delete(HIDDEN_KEY)
  } catch {
    // Nothing stored.
  }
  for (const [field, spec] of Object.entries(manifest.userConfig ?? {})) {
    if (!KEPT_ON_RESET.has(field) && spec.default !== undefined) S.options = { ...S.options, [field]: spec.default as string | number | boolean }
  }
  Object.assign(S.config, readConfig(S.options))
  applyHidden(S.config, S.hidden)
  const flag = rowOf('reset_to_defaults')
  if (flag && flag.value === true) await $.config.set({ key: flag.key, value: false as never })
  return changed
}

// ---- model facts (see facts.ts)

const LEGACY_SETTINGS = ['skill_routing', 'gate_threshold', 'fits_threshold', 'skill_trim_hint', 'tool_routing', 'tool_save', 'tool_threshold', 'tool_save_threshold', 'tool_max', 'escalation', 'escalate_failures', 'escalate_repeats', 'escalate_max', 'shortlist_size']

const today = async ($: EngineInterface) => new Date(await $.clock.now()).toISOString()

// What the plugin has seen locally of Claude's models: ids learned from responses and /model,
// and the families this Claude Code lists. Never from the network.
function seenModels() {
  const ids = new Set<string>()
  for (const f of Object.values(S.caps?.families ?? {})) if (f?.id) ids.add(f.id)
  if (S.executed?.model) ids.add(S.executed.model)
  for (const raw of S.available.raw) if (/^claude-/.test(raw)) ids.add(raw)
  return { ids: [...ids].filter(id => !/\[|fast|1m|plan/i.test(id)), families: (Object.keys(S.available.models) as Family[]).filter(allowed) }
}

// Why a refresh is worth running, from local facts only.
const refreshReminder = () => reminderFor(seenModels(), S.facts, S.now, S.config.factsStaleDays)

function refreshLines(): string[] {
  const { lines } = refreshReminder()
  return lines.length > 0 ? [`refresh suggested: ${lines.join('; ')}. Run ${REFRESH_COMMAND}`] : []
}

function factsStatus() {
  const n = Object.keys(S.facts.items).length
  return `model facts: ${n === 0 ? `built-in snapshot of ${PRICING_AS_OF}` : `${n} stored item(s), last refresh ${S.facts.updated?.slice(0, 10) ?? '?'}`} (/jev-model facts)`
}

async function loadFacts($: EngineInterface) {
  try {
    S.facts = normalizeFacts(await $.store.get(FACTS_KEY))
  } catch {
    S.facts = emptyFacts()
  }
  applyFacts()
  try {
    const keys = [...Object.keys((await $.store.get(HIDDEN_KEY)) ?? {}), ...Object.keys(S.options)]
    S.legacy = LEGACY_SETTINGS.filter(k => keys.includes(k))
  } catch {
    S.legacy = []
  }
}

// The stored prices and wording take effect.
function applyFacts() {
  setStoredPrices(priceLayer(S.facts))
  applyHidden(S.config, S.hidden)
}

async function saveFacts($: EngineInterface, facts: Facts) {
  S.facts = facts
  applyFacts()
  if (Object.keys(facts.items).length === 0 && facts.previous === undefined) await $.store.delete(FACTS_KEY)
  else await $.store.set(FACTS_KEY, facts)
}

// Once per session, a toast says a refresh is worth running; never the network, never a block.
async function remindRefresh($: EngineInterface) {
  S.now = await $.clock.now()
  if (!S.config.refreshReminder || S.reminded) return
  const { reasons, lines } = refreshReminder()
  if (reasons.length === 0) return
  S.reminded = true
  try {
    $.ui.toast(`jev-router: ${lines.join('; ')}. Run ${REFRESH_COMMAND}`)
  } catch {
    // The status page still says so.
  }
  // Names and numbers only, never prompt text.
  await log($, { type: 'reminder', reasons })
}

// A price estimated from another model is said once, never silently used.
async function announceEstimates($: EngineInterface, decision: Decision) {
  const fresh = new Set<string>()
  for (const c of decision.candidates ?? []) {
    const m = /^estimated-from (.+)$/.exec(c.price ?? '')
    const model = S.caps?.families[c.family]?.id ?? (c.family === familyOf(S.executed?.model) ? S.executed?.model : undefined)
    if (m && model && !S.estimated.has(model)) fresh.add(`${model}|${m[1]}`)
  }
  for (const pair of fresh) {
    const [model, from] = pair.split('|') as [string, string]
    S.estimated.add(model)
    const text = `jev-router: no price for ${model}; costed like ${from} until you run ${REFRESH_COMMAND}`
    // The refresh reminder already toasted the same news this session; the notice in the conversation still says it.
    if (!S.reminded) try { $.ui.toast(text) } catch { /* the notice and the status page still say so */ }
    await chatNotice($, text)
  }
}

async function showFactsText($: EngineInterface): Promise<string> {
  await refreshModels($)
  const seen = seenModels()
  return JSON.stringify({
    plugin_version: S.version || undefined,
    families_listed: Object.keys(S.available.models),
    models_seen: seen.ids,
    models_priced: knownPriceIds(),
    models_without_price: seen.ids.filter(id => !hasPrice(id)),
    builtin_snapshot: PRICING_AS_OF,
    stored: Object.fromEntries(Object.entries(S.facts.items).map(([id, item]) => [id, { value: item.value, source: item.source, date: item.date, by: item.by }])),
    tier_efforts: Object.fromEntries(EFFORTS.map(e => [e, String(settingValue(S.options, `effort_${e}`, S.hidden, factValues(S.facts)))])),
    tier_descriptions: Object.fromEntries(FAMILIES.map(f => [f, String(settingValue(S.options, `model_${f}`, S.hidden, factValues(S.facts)))])),
    feasible_template: S.config.feasibleTemplate,
    set_by_you: Object.fromEntries(Object.entries(SHARED).filter(([n, spec]) => spec.where === 'store' && userSet(S.hidden, n) && (n.startsWith('model_') || n.startsWith('effort_'))).map(([n]) => [n, true])),
  }, null, 2)
}

async function setFacts($: EngineInterface, input: Input): Promise<string> {
  if (!S.hiddenLoaded) await loadHidden($)
  S.now = await $.clock.now()
  const now = await today($)
  const checked = checkInput(input, S.facts, { now, userSet: name => userSet(S.hidden, name) })
  if (!checked.ok) return `jev-router: nothing was stored.\n${checked.errors.map(x => `- ${x}`).join('\n')}`
  const before = S.facts.items
  await saveFacts($, applyItems(S.facts, checked.items, now))
  S.reminded = false
  const diff = diffText(before, S.facts.items)
  await log($, { type: 'facts', via: 'refresh', stored: Object.keys(checked.items), skipped: checked.skipped.length })
  return [
    `jev-router: stored ${Object.keys(checked.items).length} item(s) from ${String(input.source)}; the previous version is kept (/jev-model facts rollback).`,
    ...(diff.length > 0 ? diff : ['(nothing changed: the values were the same)']),
    ...(checked.skipped.length > 0 ? ['Left alone: ' + checked.skipped.join(', ')] : []),
    'Tier and effort descriptions are proposals: show the person this diff and let them decide (/jev-model facts rollback undoes it).',
  ].join('\n')
}

async function factsCommand($: EngineInterface, raw: string): Promise<string> {
  const args = raw.trim().split(/\s+/).filter(Boolean)
  const sub = args[1]?.toLowerCase()
  if (sub === undefined) {
    const items = describeItems(S.facts)
    return [
      `jev-router model facts (built-in snapshot ${PRICING_AS_OF}; order of use: set by you, then refresh, then snapshot, then an estimate from the family's latest price)`,
      ...(items.length > 0 ? items : ['nothing stored: the built-in snapshot and wording are in use']),
      `known prices: ${knownPriceIds().join(', ')}`,
      'Commands: /jev-model facts rollback | clear | price <model> <input> <output> [read] · /jev-model refresh',
    ].join('\n')
  }
  if (sub === 'rollback') {
    const back = rollback(S.facts)
    if (!back) return 'jev-router: no earlier version to go back to.'
    const diff = diffText(S.facts.items, back.items)
    await saveFacts($, back)
    return ['jev-router: went back to the previous facts.', ...diff].join('\n')
  }
  if (sub === 'clear') {
    await saveFacts($, emptyFacts())
    return 'jev-router: stored facts cleared; the built-in snapshot and wording are back in use.'
  }
  if (sub === 'price') {
    const [id, input, output, read] = [args[2], Number(args[3]), Number(args[4]), args[5] === undefined ? undefined : Number(args[5])]
    if (!id || !/^claude-[a-z0-9.-]+$/.test(id) || familyOf(id) === undefined || !Number.isFinite(input) || !Number.isFinite(output) || input <= 0 || output < input || (read !== undefined && (!Number.isFinite(read) || read < 0))) {
      return 'jev-router: /jev-model facts price <model id> <input> <output> [cache read] (USD per million tokens; output at least input).'
    }
    await saveFacts($, userPrice(S.facts, id, input, output, read, await today($)))
    S.reminded = false
    return `jev-router: ${id} is priced at in ${input} / out ${output}${read !== undefined ? ` / read ${read}` : ''} (set by you; a refresh leaves it alone).`
  }
  return 'jev-router: /jev-model facts [rollback | clear | price <model> <input> <output> [read]]'
}

function statusText() {
  const c = S.config
  const fams = Object.entries(S.available.models).map(([f, m]) => `${f}=${m}`).join(', ') || 'none found'
  const fam = (f: Family) => {
    const v = S.caps?.families[f]
    if (!v?.id) return `${f}: id not learned`
    const effort = v.effort === undefined ? 'effort unknown' : v.effort ? 'takes effort' : 'no effort'
    return `${f}: ${v.id}, ${v.ok ? 'seen answering' : 'not seen answering yet'}, ${effort} (from ${v.source ?? '?'})`
  }
  const known = (Object.keys(S.available.models) as Family[]).map(fam).join('; ') || 'nothing to learn'
  const retry = S.caps?.retryOk === undefined ? 'untested' : S.caps.retryOk ? 'works' : 'does not work'
  const caps = `Claude Code ${S.version || '?'}: ${known} | resend after a failed step: ${retry}`
  const last = S.lastStep
    ? `last step: ${String(S.lastStep.from_model)} → ${String(S.lastStep.sent_model)} (answered by ${String(S.lastStep.answered_by ?? '?')}), effort ${String(S.lastStep.from_effort ?? '-')} → ${String(S.lastStep.sent_effort ?? '-')} [${(S.lastStep.reasons as string[] | undefined)?.join(', ') ?? ''}]`
    : 'no routed step yet'
  return [
    `jev-router model routing: ${c.routing} (the cheapest tier/effort Jev judges ≥ ${c.feasibleThreshold} feasible, the likeliest among those within ${Math.round(c.cost.tolerance * 100)}% of its cost; costed over ${horizonNow().horizon} requests (${horizonNow().source}); fallback ${c.fallback} when Jev gives no answer)`,
    `decision routing: ${c.decisionRouting ? 'on' : 'off'} (assistant-owned judgments only; confidence threshold ${c.decisionConfidence})`,
    `models from this Claude Code (${S.available.source}): ${fams}`,
    `log: ${c.writeLog ? 'on' : 'off'}`,
    `learned: ${caps}`,
    `failed this session: ${[...S.failed].join(', ') || 'none'}`,
    `subscription rate limits seen: ${S.subscription === undefined ? 'not yet' : S.subscription ? 'yes' : 'no'}`,
    `costs: cache TTL ${c.cache.ttl}${c.cache.ttl === 'auto' ? ` (${S.subscription ? '1h, subscription' : '5m until a subscription or a 1h write is seen'})` : ''}; output per request ${EFFORTS.filter(e => (S.outputs[e]?.length ?? 0) > 0).map(e => `${e} ${median(S.outputs[e]!)} tokens (${S.outputs[e]!.length} seen)`).join(', ') || 'not seen yet'}; effort changes are not costed as a cache rebuild`,
    `Jev context: recent excerpts ${c.awareness.enabled ? 'on' : 'off'} (${c.awareness.messages} messages, ${c.awareness.maxChars} chars)`,
    factsStatus(),
    ...refreshLines(),
    ...(S.legacy.length > 0 ? [`ignored settings from versions before 0.8.0 (skill, saved-tool and escalation features were removed): ${S.legacy.join(', ')}`] : []),
    last,
    ...(S.lastStep ? [cacheText(S.lastStep)] : []),
    'commands: /jev-model on | dry-run | off (model routing) | cache | fallback <session|haiku|sonnet|opus> | settings | set | unset | defaults | probe | reset | models | facts | refresh · /jev-log [clear] · /jev-data',
  ].join('\n')
}

function feasibleText(step: Record<string, unknown>) {
  const f = step.jev_feasible as Record<string, Record<string, number>> | undefined
  if (!f || Object.keys(f).length === 0) return ''
  return ` · feasibility ${Object.entries(f).map(([family, levels]) => `${family} ${Object.entries(levels).map(([e, v]) => `${e} ${v}`).join('/')}`).join(', ')} (Jev judgment, not a measured success rate)`
}

function cacheText(step: Record<string, unknown>) {
  const advice = step.cache_advice as CacheAdvice | undefined
  const observed = step.observed_usage as UsageLike | undefined
  const recommendation = step.final_recommended as { model?: string; effort?: string | number } | undefined
  const jev = step.jev_recommended as { how?: string; usd?: number } | undefined
  const estimate = advice?.estimate
  const cost = estimate ? `estimated switch premium ${estimate.switchingPremium.toFixed(6)} API-equivalent USD, breakeven ${estimate.breakevenTurns ?? 'never in this scenario'} future turns` : 'estimated switch cost/breakeven unknown'
  return `final ${recommendation?.model ?? '?'}/${recommendation?.effort ?? '-'} · ${jev?.how ?? 'no decision'}${jev?.usd !== undefined ? ` ~$${jev.usd}` : ''} · cache ${advice?.evidence.status ?? 'unknown'} [${advice?.reason ?? 'unavailable'}/${advice?.effortReason ?? 'unavailable'}] · observed read/write ${observed?.cache_read_input_tokens ?? 'unknown'}/${observed?.cache_creation_input_tokens ?? 'unknown'} tokens · ${cost}${feasibleText(step)}`
}

export const register: Register = (on, options) => {
  S.options = { ...options }
  S.config = readConfig(options)
  const config = S.config
  S.hiddenLoaded = false

  on('session.start', async ($, e, next) => {
    await checkSession($)
    await $.command.register({ name: 'jev-log', description: 'Show recent Jev router rounds and clear local logs', argumentHint: '[clear [today|all]]' })
    await $.command.register({
      name: 'jev-data',
      description: 'Inspect or clear Jev router logs and local learned data',
      argumentHint: '[status | clear logs [today|all] | clear learned | clear all]',
    })
    await $.command.register({
      name: 'jev-model',
      description: 'Jev routing: status, model on/dry-run/off, cache, fallback, settings, set, unset, defaults, probe, reset, models, facts, refresh',
      argumentHint: 'status | on | dry-run | off | cache | fallback <model> | settings | set <name> <value> | unset <name> | defaults | probe | reset | models | facts [rollback | clear | price <model> <input> <output> [read]] | refresh',
    })
    if (config.resetRequested) {
      try {
        const changed = await resetDefaults($)
        await log($, { type: 'reset', via: 'setting', changed })
        $.ui.toast(`jev-router: settings reset to defaults (${changed.length} changed)`)
      } catch {
        // The switch stays on; the next load tries again.
      }
    }
    await refreshModels($)
    await loadCaps($)
    await loadHidden($)
    await loadFacts($)
    await codeNotice($)
    const idle = inactiveReason(config)
    if (idle) setStatus($, idle)
    if (config.enabled && config.key) {
      await $.tool.register({ name: 'get_model_facts', description: SHOW_FACTS_DESCRIPTION, inputSchema: SHOW_FACTS_SCHEMA, isDeferred: false })
      await $.tool.register({ name: 'set_model_facts', description: MODEL_FACTS_DESCRIPTION, inputSchema: MODEL_FACTS_SCHEMA, isDeferred: false })
    }
    if (config.enabled && config.key && config.decisionRouting) {
      await $.tool.register({ name: 'decide', description: DECISION_DESCRIPTION, inputSchema: DECISION_SCHEMA, isDeferred: false })
    }
    await log($, {
      type: 'session',
      enabled: config.enabled,
      has_key: config.key.length > 0,
      routing: config.routing,
      feasibility_threshold: config.feasibleThreshold,
      fallback: config.fallback,
      claude_code: S.version,
      models: S.available.models,
      models_source: S.available.source,
      probed: S.caps !== undefined,
      facts: Object.keys(S.facts.items).length,
    })
    await remindRefresh($)
    return next(e)
  })

  on('tool.call', { tool: 'mcp__jev-router__get_model_facts' }, async $ => ({ result: await showFactsText($) }))
    .catch(() => ({ result: 'jev-router: model facts are unavailable.' }))
  on('tool.call', { tool: 'mcp__jev-router__set_model_facts' }, async ($, e) => ({ result: await setFacts($, e as unknown as Input) }))
    .catch(() => ({ result: 'jev-router: the facts were not stored (the hook failed).' }))

  on('tool.call', { tool: 'mcp__jev-router__decide' }, async ($, e) => {
    const input = { decision_owner: e.decision_owner, authority: e.authority, state: e.state, questions: e.questions }
    const prepared = prepareDecision(input, [config.key])
    if ('status' in prepared) return { result: decisionText(prepared) }
    if (!config.enabled || !config.key || !config.decisionRouting) return { result: decisionText({ status: 'unavailable', reason: !config.key ? 'no-key' : 'decision-routing-disabled' }) }
    if (!S.hiddenLoaded) await loadHidden($)
    const started = await $.clock.now()
    const result = await evaluateDecision(prepared, config.model, config.decisionConfidence, sender($, started + config.timeoutMs))
    // Question ids, rubrics, facts, options and answers are model-authored text:
    // keep only counts and numeric call metadata in the optional log.
    await log($, { type: 'decision', outcome: result.status, question_count: Object.keys(prepared.questions).length, uncertain_count: result.uncertain?.length ?? 0, threshold: config.decisionConfidence, total_ms: (await $.clock.now()) - started })
    return { result: decisionText(result) }
  }).catch(() => ({ result: decisionText({ status: 'unavailable', reason: 'decision-hook-failed' }) }))

  on('prompt.submit', async ($, e, next) => {
    await checkSession($)
    const origin = e.origin as PromptOrigin | undefined

    // A probe subagent's reply ("OK") would enter the conversation as another
    // session's message and start a turn: it is kept out, with one short line.
    if ((origin as { kind?: string } | undefined)?.kind === 'peer') {
      const agent = [...S.probeAgents].find(id => e.text.includes(id))
      if (agent) {
        S.probeAgents.delete(agent)
        return { drop: 'jev-router: model probe finished' }
      }
    }

    // The probe's own prompts: bind the next probe to the turn they start.
    const id = `${(await $.clock.now()).toString(36)}-${++S.roundSeq}`

    // An armed retry check rides the person's next message ($.prompt.submit
    // does not start a turn in every host, the VS Code panel among them).
    if (S.probeQueue.length > 0 && e.turnId === undefined && isRoutedOrigin(origin) && !isOwnPlugin(origin, $.plugin.name)) {
      const probe = S.probeQueue.shift()
      S.pendingProbe = probe
      S.nextDecision = undefined
      await log($, {
        type: 'round',
        round: id,
        origin: origin?.kind ?? 'none',
        outcome: 'skipped',
        reason: 'probe',
        probe: 'retry check',
        probes_left: S.probeQueue.length,
      })
      return next(e)
    }
    const text = e.text
    const midTurn = e.turnId !== undefined
    const base = {
      round: id,
      origin: origin?.kind ?? 'none',
      prompt: { chars: text.length, sha256_12: await sha256Prefix(text) },
    }

    if (!midTurn) S.nextDecision = undefined

    const skip = (reason: string) => log($, { type: 'round', ...base, outcome: 'skipped', reason }).then(() => next(e))
    // Not working at all: the status line says why, on every message.
    const idle = inactiveReason(config)
    if (idle) setStatus($, idle)
    if (!config.enabled) return skip('disabled')
    if (!config.key) return skip('no-key')
    if (!isRoutedOrigin(origin)) return skip('origin')
    if (text.trimStart().startsWith('/')) return skip('slash-command')
    if (text.trim().length === 0) return skip('empty')

    // Before the deadline is worked out: it uses the stored timeout.
    if (!S.hiddenLoaded) await loadHidden($)
    // Probing comes first: a message that needs a probe (first use, a new
    // Claude Code) waits for it to end, then Jev chooses the model.
    let chosen = ''
    if (!midTurn && config.routing !== 'off' && config.autoProbe && config.probeWaitMs > 0) {
      const probing = await autoProbe($, 'first use on this Claude Code')
      if (probing.length > 0) {
        setStatus($, `probing ${probing.join(', ')} before choosing a model`)
        const waitStart = await $.clock.now()
        const done = await waitForProbes($, probing, config.probeWaitMs)
        await log($, { type: 'probe', kind: 'wait', families: probing, done, waited_ms: (await $.clock.now()) - waitStart })
      }
    }
    const started = await $.clock.now()
    const deadline = started + config.timeoutMs
    if (S.available.source === 'not-read') await refreshModels($)
    if (!S.version) await loadCaps($)
    // The prompt, then the conversation excerpts, share one state budget Jev can take.
    const sent = scrubText(text, [config.key]).slice(0, Math.min(config.maxPromptChars, STATE_CHAR_BUDGET - STATE_RESERVE))
    let messages
    // Sharing recent context off also keeps the work facts home: only the prompt goes.
    const sharing = config.awareness.enabled
    if ((sharing && config.awareness.maxChars > 0) || (sharing && (config.workSummary || config.codeSnippets))) {
      try { messages = await $.session.messages() } catch { /* unknown; never reuse another session's transcript */ }
    }
    // The work (a summary, an outline and snippets) goes with the routing facts, so only
    // while models are routed. It is sized first: the excerpts take what it leaves.
    const summary = config.routing !== 'off' && sharing && config.workSummary ? workFacts(messages, await gitFacts($)) : undefined
    const snippets = config.routing !== 'off' && sharing && config.codeSnippets ? codeSnippets(messages, [config.key]) : []
    const outlines = config.routing !== 'off' && sharing && config.codeSnippets ? codeOutline(messages, [config.key]) : []
    const work = composeWork(summary, snippets, outlines)
    const workChars = work ? JSON.stringify(work).length : 0
    const recent = recentContext(messages, text, { ...config.awareness, maxChars: Math.min(config.awareness.maxChars, Math.max(0, STATE_CHAR_BUDGET - STATE_RESERVE - sent.length - workChars)) }, [config.key])
    if (config.routing !== 'off') await readContext($)
    // Before any response was seen (a fresh session, a plugin reload), the
    // session model stands in for the current one so context costs are known.
    const current = config.routing === 'off' ? undefined : S.executed ?? await sessionStep($)
    const families = config.routing === 'off' ? [] : routableFamilies(current)
    const facts = config.routing !== 'off' ? routingFacts(S.cache, current, S.caps, S.failed, S.lastAttempt, await $.clock.now(), cacheNow(), S.windows, S.executed ? 'last-response' : 'session-model', work) : undefined

    const result: RouteResult = await route(
      sent,
      {
        model: config.model,
        modelFamilies: families,
        effortLevels: config.effortLevels,
        modelDescriptions: config.modelDescriptions,
        feasibleTemplate: config.feasibleTemplate,
        recentContext: recent.text,
        routingContext: facts,
        monotonic: config.tierMonotonic,
      },
      sender($, deadline),
      () => $.clock.now(),
    )

    // Jev judged each tier and effort; the cheapest feasible pair runs.
    const evidence = cacheEvidence(S.cache, await $.clock.now(), cacheNow())

    const decision = decide(id, result.feasible, families, (family: Family, effort: Effort) => {
      const known = S.caps?.families[family]
      const model = known?.id ?? (family === familyOf(current?.model) ? current?.model : undefined)
      return pairCost(model, effort, current, evidence, S.outputs, costNow())
    }, config.feasibleThreshold, config.cost.tolerance)
    // A prompt typed during a turn joins that turn: its decision stands.
    if (!midTurn && config.routing !== 'off') {
      S.nextDecision = decision
      // The moment Jev decides: the status line says what it chose. Whether the
      // chat panel draws it is host-dependent; the model and effort the panel
      // shows are the session's and cannot be set from a mod.
      const chose = `${decision.family ?? `keep(${decision.modelReason ?? '-'})`}/${decision.effort ?? `keep(${decision.effortReason ?? '-'})`}`
      chosen = `${chose}${config.routing === 'dry-run' ? ' (dry-run)' : ''}`
      S.chosenModel = chosen
      setStatus($, `model ${chosen}`)
    }

    // What Jev chose, in one line; a Jev error shows as one.
    if (!midTurn) {
      const parts = [`model ${chosen || 'off'}`]
      if (result.outcome === 'error') parts.push(`Jev error: ${result.reason ?? 'unknown'}`)
      const summary = parts.join(' · ')
      setStatus($, summary)
      if (config.chatNotice) await chatNotice($, `jev-router: ${summary}`)
    }

    await log($, {
      type: 'round',
      ...base,
      mid_turn: midTurn,
      sent_chars: sent.length,
      // Only what was sent, in counts: no path, no command, no code.
      work: work ? { tool_calls: Object.values(work.recent_tool_calls ?? {}).reduce((a, b) => a + b, 0), edited: work.edited_files?.length ?? 0, read: work.read_files?.length ?? 0, git: work.repository != null, snippets: work.code_snippets?.length ?? 0, outlines: work.code_outline?.length ?? 0 } : undefined,
      outcome: result.outcome,
      reason: result.reason,
      model_routing: config.routing,
      jev_feasible: result.feasible,
      jev_feasible_raw: result.feasibleRaw,
      cost_basis: config.routing !== 'off' ? { context_tokens: evidence.contextTokens ?? null, cache: evidence.status, ttl: evidence.ttlSource, horizon: horizonNow().horizon, horizon_source: horizonNow().source, tolerance: config.cost.tolerance, outputs: outputSummary(S.outputs) } : undefined,
      candidates: decision.candidates?.map(c => ({ pair: `${c.family}/${c.effort}`, ...c, family: undefined, effort: undefined })),
      awareness: { source: recent.source, messages: recent.messages, chars: recent.text.length, truncated: recent.truncated },
      decision: {
        family: decision.family,
        effort: decision.effort,
        how: decision.how,
        reason: decision.modelReason,
        usd: decision.usd,
        threshold: decision.feasibleThreshold,
      },
      jev_calls: result.calls,
      total_ms: (await $.clock.now()) - started,
    })

    await announceEstimates($, decision)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The turn's id first appears here: bind the decision (or probe) to it.
  on('turn.start', async ($, e, next) => {
    if ((e as { agentId?: string }).agentId !== undefined) return next(e)
    await checkSession($)
    S.mainTurn = e.turnId
    await autoProbe($, 'first use on this Claude Code')
    S.attempts.set(e.turnId, { ...EMPTY_ATTEMPT })
    while (S.attempts.size > KEPT_TURNS) {
      const oldest = S.attempts.keys().next().value
      if (oldest === undefined) break
      S.attempts.delete(oldest)
    }
    S.turnPlans.delete(e.turnId)
    if (S.pendingProbe) {
      S.turnProbes.set(e.turnId, S.pendingProbe)
      S.pendingProbe = undefined
    } else if (S.nextDecision) {
      S.turnDecisions.set(e.turnId, S.nextDecision)
      S.nextDecision = undefined
      while (S.turnDecisions.size > KEPT_TURNS) {
        const oldest = S.turnDecisions.keys().next().value
        if (oldest === undefined) break
        S.turnDecisions.delete(oldest)
        S.turnPlans.delete(oldest)
        S.turnSteps.delete(oldest)
        S.attempts.delete(oldest)
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    // Subagents keep the model they were started with; their steps still
    // teach which full id each family resolves to (a probe spawns them).
    if (e.agentId !== undefined) {
      const result = yield* next(e)
      if (result.usage?.model === e.model) await learnStep($, e, true, 'subagent-step')
      if (result.usage?.model) await noteContextSeen($, result.usage.model, result.usage)
      return result
    }
    await checkSession($)

    const probe = S.turnProbes.get(e.turnId)
    if (probe) {
      let requestAt = await $.clock.now()
      let first
      try {
        first = yield* next({ ...e, model: PROBE_BAD_MODEL })
      } catch {
        first = undefined
      }
      if (first?.usage) {
        await saveCaps($, c => ({ ...c, retryOk: false }))
        await recordStep($, first.usage, { model: PROBE_BAD_MODEL, effort: e.effort }, requestAt, { type: 'probe', kind: 'retry', turn_id: e.turnId, sent_model: PROBE_BAD_MODEL, sent_effort: e.effort, retry_ok: false })
        return first
      }
      requestAt = await $.clock.now()
      const again = yield* next(e)
      await saveCaps($, c => ({ ...c, retryOk: again.usage !== null }))
      await recordStep($, again.usage, e, requestAt, { type: 'probe', kind: 'retry', turn_id: e.turnId, sent_model: e.model, sent_effort: e.effort, retry_ok: again.usage !== null })
      return again
    }

    const decision = S.turnDecisions.get(e.turnId)
    let frozen = S.turnPlans.get(e.turnId)
    if (!frozen) {
      await readContext($)
      // Actual response history supplies evidence, never a cache routing veto.
      // Preserve the original planStep confidence/capability/fallback behavior.
      const actual = S.executed
      const baseline = actual && decision
        ? { ...e, model: actual.model, effort: actual.effort ?? (actual.model === e.model ? e.effort : undefined) }
        : e
      const ideal = planStep(e, decision, config.routing === 'off' ? 'off' : 'on', S.caps, S.failed, config.fallback)
      const model = ideal.model
      const proposedEffort = ideal.effort
      // Only a named level is ever introduced (never a numeric budget carried
      // over from another request); the engine's own pass through unchanged.
      const effort = proposedEffort === e.effort || proposedEffort === undefined || isEffort(proposedEffort) ? proposedEffort : e.effort
      const advice = decision && config.routing !== 'off'
        ? cacheAdvice(baseline, { model, effort }, S.cache, await $.clock.now(), cacheNow())
        : undefined
      frozen = {
        plan: {
          model, effort, changed: false,
          wouldModel: model !== e.model ? model : undefined,
          wouldEffort: effort !== e.effort ? String(effort ?? 'none') : undefined,
          reasons: [...(config.routing === 'dry-run' ? ['dry-run'] : []), ...ideal.reasons],
        }, advice,
      }
      S.turnPlans.set(e.turnId, frozen)
      while (S.turnPlans.size > KEPT_TURNS) {
        const oldest = S.turnPlans.keys().next().value
        if (oldest === undefined) break
        S.turnPlans.delete(oldest)
        S.turnSteps.delete(oldest)
        S.attempts.delete(oldest)
      }
    }
    const final = frozen.plan
    const apply = config.routing === 'on' && decision !== undefined
    const plan = apply
      ? { ...final, changed: final.model !== e.model || final.effort !== e.effort }
      : { ...final, model: e.model, effort: e.effort, changed: false }
    const target = familyOf(plan.model)
    const entry: Record<string, unknown> = {
      type: 'step',
      round: decision?.round,
      turn: e.turnId.slice(-8),
      turn_id: e.turnId,
      index: e.index,
      routing: config.routing,
      from_model: e.model,
      from_effort: e.effort,
      sent_model: plan.model,
      sent_effort: plan.effort,
      would_model: plan.wouldModel,
      would_effort: plan.wouldEffort,
      reasons: plan.reasons,
      jev_recommended: decision ? { model: decision.family, effort: decision.effort, how: decision.how ?? decision.modelReason, usd: decision.usd } : undefined,
      jev_feasible: decision?.feasible,
      final_recommended: { model: final.model, effort: final.effort },
      cache_advice: frozen.advice,
    }
    let requestAt = await $.clock.now()
    if (!plan.changed) {
      const result = yield* next(e)
      entry.stop = result.stopReason
      await recordStep($, result.usage, e, requestAt, entry)
      return result
    }

    let sent = { ...e, model: plan.model, effort: plan.effort as typeof e.effort }
    let result
    let failure: unknown
    let streamed = false
    let failed = false
    let reprobes = 0
    for (;;) {
      result = undefined
      failure = undefined
      try {
        const stream = next(sent)
        let completed = false
        try {
          let item = await stream.next()
          while (!item.done) {
            streamed = true
            yield item.value
            item = await stream.next()
          }
          result = item.value
          completed = true
        } finally {
          if (!completed) await stream.return(undefined as never)
        }
      } catch (err) {
        failure = err
      }
      failed = !next.signal.aborted && result?.usage == null && result?.stopReason == null
      const family = familyOf(sent.model)
      // The routed request failed: back to the probe, which relearns the id and
      // is waited for, then the same pair is asked again. Twice at most; then
      // the fallback. Only where a failed step is known to be safe to send again.
      if (!failed || !family || reprobes >= MAX_REPROBES || !config.autoProbe || !S.caps?.retryOk || streamed) break
      reprobes++
      S.autoProbed.delete(family)
      const probing = await autoProbe($, `a routed request to ${family} failed (probe ${reprobes} of ${MAX_REPROBES})`, family)
      if (probing.length > 0) await waitForProbes($, probing, config.probeWaitMs)
      sent = { ...sent, model: S.caps?.families[family]?.id ?? sent.model }
      entry.reprobes = reprobes
      requestAt = await $.clock.now()
    }
    if (reprobes > 0 && !failed) {
      // A later step of this turn goes the way this one did.
      entry.sent_model = sent.model
      S.turnPlans.set(e.turnId, { plan: { ...final, model: sent.model, effort: sent.effort }, advice: frozen.advice })
    }
    if (failed) {
      const target = familyOf(sent.model)
      if (target) {
        S.failed.add(target)
        // Its id may have changed with an update: learn it again, and wait.
        if (reprobes === 0) {
          const probing = await autoProbe($, `a routed request to ${target} failed`, target)
          if (probing.length > 0) await waitForProbes($, probing, config.probeWaitMs)
        }
      }
      entry.fallback = reprobes > 0 ? `routed-request-failed after ${reprobes} probe${reprobes === 1 ? '' : 's'}` : 'routed-request-failed'
      entry.failed_recommendation = entry.final_recommended
      // Pin every remaining step to the fallback. Never retry the same bad
      // target inside a tool loop or silently re-evaluate Jev's recommendation.
      S.turnPlans.set(e.turnId, { plan: { model: e.model, effort: e.effort, changed: false, reasons: ['model:failed-this-session', 'fallback-pinned'] } })
      // Only where the probe saw a failed step sent again on the session's own model.
      if (S.caps?.retryOk && !streamed) {
        requestAt = await $.clock.now()
        result = yield* next(e)
        entry.fallback = `${String(entry.fallback)}: resent on the session model`
        entry.sent_model = e.model
        entry.sent_effort = e.effort
        entry.final_recommended = { model: e.model, effort: e.effort }
        entry.failed_cache_advice = entry.cache_advice
        delete entry.cache_advice
      }
    }
    entry.stop = result?.stopReason
    await recordStep($, result?.usage, { model: String(entry.sent_model), effort: entry.sent_effort as typeof e.effort }, requestAt, entry)
    if (!result) throw failure ?? new Error('jev-router: routed request failed; retry capability was not confirmed')
    return result
  })

  // A /model switch names the full id the alias resolved to.
  on('classic.PostModelSwitch', async ($, e, next) => {
    await checkSession($)
    // Only the id is learned. A /model choice is the session model, which is
    // the fallback; Jev still judges every turn.
    await learnStep($, { model: e.to_model }, false, 'model-switch')
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    clearConversation(`session-${e.reason}`)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    S.cache = resetCache(S.cache, 'compaction')
    S.lastAttempt = undefined
    S.attempts.clear()
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    const meta = e as { agentId?: string; turnId?: string }
    const turnId = meta.turnId ?? S.mainTurn
    if (meta.agentId === undefined && turnId && S.attempts.has(turnId)) {
      const facts = S.attempts.get(turnId)!
      S.attempts.set(turnId, { ...facts, toolFailures: facts.toolFailures + (result.isError === true ? 1 : 0), deniedTools: facts.deniedTools + (result.deny !== undefined ? 1 : 0) })
    }
    return result
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    // A subagent's turn ending is not the person's turn ending.
    if ((e as { agentId?: string }).agentId !== undefined) return next(e)
    S.lastAttempt = S.attempts.get(e.turnId) ?? S.lastAttempt
    if (S.mainTurn === e.turnId) S.mainTurn = undefined
    const requests = S.stepCounts.get(e.turnId)
    S.stepCounts.delete(e.turnId)
    if (requests) {
      S.turnLengths = [...S.turnLengths, requests].slice(-KEPT_TURN_LENGTHS)
      try {
        await $.store.set(TURNLEN_KEY, S.turnLengths)
      } catch {
        // Kept for this session only.
      }
    }
    await readContext($)
    await remindRefresh($)

    // One line under the answer: which model really answered the turn, what
    // Jev asked for and why a step was kept. Only for a turn the router routed.
    const decision = S.turnDecisions.get(e.turnId)
    const step = S.turnSteps.get(e.turnId)
    if (!decision || config.routing === 'off' || e.isAborted) return next(e)
    const answered = step?.answered_by ?? e.usage?.model ?? 'unknown'
    const sent = step?.sent_model ? String(step.sent_model) : answered
    const effort = step?.sent_effort !== undefined ? `/${String(step.sent_effort)}` : ''
    const fellBack = ((step?.reasons as string[] | undefined) ?? []).find(x => x.startsWith('model:fallback-'))
    const cost = decision.usd !== undefined ? ` ~$${decision.usd.toFixed(3)}/${horizonNow().horizon} requests` : ', cost unknown'
    const jev = decision.family
      ? decision.how === 'none-feasible-most-capable'
        ? `no pair judged feasible, most able ${decision.family}/${decision.effort}${cost}`
        : decision.how === 'most-feasible-within-tolerance'
          ? `most feasible within ${Math.round(config.cost.tolerance * 100)}% of the cheapest: ${decision.family}/${decision.effort}${cost}`
          : `cheapest feasible ${decision.family}/${decision.effort}${cost}`
      : fellBack
        ? `fallback ${fellBack.slice('model:fallback-'.length)}`
        : `no Jev answer (${decision.modelReason ?? 'none'}), session model kept`
    const note = config.routing === 'dry-run' ? ' · dry-run, nothing was switched' : ''
    const text = `jev-router: answered by ${answered}${answered !== sent ? ` (sent ${sent})` : ''}${effort ? ` · requested effort ${effort.slice(1)}` : ''} · ${jev}${note}`
    // turn.complete shows any text that differs from the answer beneath it, so
    // the note alone is returned; the transcript's record is never rewritten.
    const res = await next(e)
    return { ...res, text }
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'jev-model' }, async ($, e) => {
    if (!S.hiddenLoaded) await loadHidden($)
    const rawArgs = e.args.trim()
    if (/^settings?$/i.test(rawArgs)) return { text: hiddenText() }
    const setMatch = /^set\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(rawArgs)
    if (setMatch) return { text: await setHidden($, (setMatch[1] ?? '').toLowerCase(), setMatch[2]) }
    const unsetMatch = /^unset\s+(\S+)$/i.exec(rawArgs)
    if (unsetMatch) return { text: await unsetHidden($, (unsetMatch[1] ?? '').toLowerCase()) }
    const arg = rawArgs.toLowerCase()
    if (arg === 'cache') return { text: Object.keys(SHARED).filter(k => k.startsWith('cache_') || k.startsWith('cost_') || k.startsWith('effort_output_')).map(k => `${k} = ${String(settingValue(S.options, k, S.hidden))}`).join('\n') }
    if (arg === 'facts' || arg.startsWith('facts ')) return { text: await factsCommand($, rawArgs) }
    if (arg === 'refresh') return { text: `jev-router: the plugin never reads the web itself. To refresh prices, models and descriptions from Anthropic's own pages, run ${REFRESH_COMMAND}; it shows the changes before they are final. /jev-model facts shows what is stored.` }
    if (arg === 'on' || arg === 'off' || arg === 'dry-run') {
      const note =
        arg === 'on' && !Object.values(S.caps?.families ?? {}).some(f => f?.ok)
          ? '\nNo model has passed /jev-model probe yet, so every step keeps the session model until one does.'
          : ''
      const saved = await setOption($, 'model_routing', arg)
      if (saved.includes('is now')) {
        config.routing = arg
        S.options = { ...S.options, model_routing: arg }
      }
      return { text: saved + note }
    }
    if (arg === 'defaults') {
      try {
        const changed = await resetDefaults($)
        return {
          text: changed.length
            ? `jev-router: reset to defaults: ${changed.join(', ')}. The API key was kept. The plugin reloads.`
            : 'jev-router: every setting is already at its default. The API key was kept.',
        }
      } catch (err) {
        return { text: `jev-router: could not reset settings (${err instanceof Error ? err.message.slice(0, 120) : 'error'}).` }
      }
    }
    const fb = /^fallback\s+(session|haiku|sonnet|opus)$/.exec(arg)
    if (fb) return { text: await setOption($, 'fallback_model', fb[1] as string) }
    if (arg === 'fallback') return { text: `jev-router: fallback is ${config.fallback}. Use /jev-model fallback session|haiku|sonnet|opus.` }
    if (arg === 'reset') {
      S.failed.clear()
      S.caps = undefined
      try {
        await $.store.delete(CAPS_KEY)
      } catch {
        // Nothing stored.
      }
      return { text: 'jev-router: probe results and this session\'s failed models are cleared.' }
    }
    if (arg === 'models') {
      await refreshModels($)
      return {
        text: [
          `jev-router models (${S.available.source})`,
          `listed: ${S.available.raw.join(', ') || 'nothing'}`,
          `routable: ${Object.entries(S.available.models).map(([f, m]) => `${f}=${m}`).join(', ') || 'none'}`,
        ].join('\n'),
      }
    }
    if (arg === 'probe') {
      await refreshModels($)
      await loadCaps($)
      const lines: string[] = []
      // One tiny background subagent per family not known yet.
      for (const [family, alias] of Object.entries(S.available.models) as [Family, string][]) {
        if (!allowed(family)) {
          lines.push(`${family}: not probed (Route to Fable is off)`)
          continue
        }
        if (isKnown(family)) {
          lines.push(`${family}: already known (${S.caps!.families[family]!.id})`)
          continue
        }
        lines.push((await probeFamily($, family, alias)).line)
      }
      if (lines.length === 0) return { text: 'jev-router: this Claude Code lists no Haiku, Sonnet or Opus model to probe.' }
      if (S.caps?.retryOk === undefined) {
        S.probeQueue = [{ kind: 'retry' }]
        lines.push(`retry check armed: your next message here is first sent to a model id no account has, then resent on the session model (an error line before the answer is expected).`)
      }
      return { text: ['jev-router probe:', ...lines, 'Run /jev-model in a moment to see what was learned.'].join('\n') }
    }
    if (arg === 'probe cancel') {
      S.probeQueue = []
      S.pendingProbe = undefined
      return { text: 'jev-router: probe disarmed.' }
    }
    S.now = await $.clock.now()
    return { text: statusText() }
  })

  on('command.run', { command: 'jev-log' }, async ($, e) => {
    const args = e.args.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (args[0] === 'clear') {
      const scope = args[1] ?? 'today'
      if ((scope !== 'today' && scope !== 'all') || args.length > 2) return { text: 'jev-router: /jev-log [clear [today|all]]' }
      const result = await clearLogs($, scope)
      return {
        text: result.failed > 0
          ? `jev-router: cleared ${result.cleared} ${scope} log file(s); ${result.failed} could not be accessed.`
          : `jev-router: cleared the contents of ${result.cleared} ${scope} log file(s). Logging will continue if enabled.`,
      }
    }
    if (args.length > 0) return { text: 'jev-router: /jev-log [clear [today|all]]' }
    const file = await logFile($)
    if (!file || !(await $.fs.exists(file))) {
      return { text: S.config.writeLog ? 'jev-router: nothing logged today.' : 'jev-router: logging is off. Turn on "Write log" in the plugin settings to record rounds and steps.' }
    }
    const lines = (await $.fs.read(file)).trim().split('\n').slice(-20)
    const rows = lines.map(l => {
      try {
        const r = JSON.parse(l) as Record<string, any>
        const time = String(r.ts).slice(11, 19)
        if (r.type === 'round') {
          const calls = (r.jev_calls ?? []).map((c: any) => `${c.step}:${c.status}/${c.ms}ms`).join(' ')
          const able = (r.candidates ?? []).filter((c: any) => c.feasible >= (r.decision?.threshold ?? 0)).length
          const m = r.candidates ? ` | ${able}/${r.candidates.length} pairs feasible` : ''
          const d = r.decision ? ` → ${r.decision.family ? `${r.decision.family}/${r.decision.effort} (${r.decision.how}${r.decision.usd !== undefined ? ` ~$${r.decision.usd}` : ''})` : `keep[${r.decision.reason}]`}` : ''
          return `${time} round ${r.round} ${r.outcome}${r.reason ? ` [${r.reason}]` : ''}${m}${d}${calls ? ` | ${calls}` : ''}`
        }
        if (r.type === 'step') {
          return `${time} step #${r.index} ${r.routing}: Jev ${r.jev_recommended?.model ?? '?'}/${r.jev_recommended?.effort ?? '?'} → sent ${r.sent_model}/${r.sent_effort ?? '-'}, answered by ${r.answered_by ?? '?'} [${(r.reasons ?? []).join(', ')}]${r.fallback ? ` fallback: ${r.fallback}` : ''}\n  ${cacheText(r)}`
        }
        if (r.type === 'reset') return `${time} reset settings to defaults: ${(r.changed ?? []).join(', ') || 'nothing to change'}`
        if (r.type === 'reminder') return `${time} refresh suggested: ${(r.reasons ?? []).join(', ')}`
        if (r.type === 'facts') return `${time} facts ${r.via}: ${(r.stored ?? []).length} item(s) stored`
        if (r.type === 'probe' && r.kind === 'auto') return `${time} probe auto (${r.why}): ${(r.result ?? []).join('; ')}`
        if (r.type === 'probe') return `${time} probe ${r.kind} ${r.family ?? ''} ${r.sent_model ?? ''} ok=${r.ok ?? r.retry_ok} answered by ${r.answered_by ?? '-'}`
        return `${time} ${r.type}`
      } catch {
        return '(unreadable line)'
      }
    })
    return { text: [`jev-router log: ${file}`, ...rows].join('\n') }
  })

  on('command.run', { command: 'jev-data' }, async ($, e) => ({ text: await dataCommand($, e.args) }))
}
