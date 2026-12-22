// Model facts a refresh can update without a release: prices, tier and effort
// descriptions and the wording of the feasibility question. Pure, so tests drive
// it directly. The stored layer ranks below what the person set (/jev-model set,
// /jev-model facts price) and above the built-in snapshot in cache.ts.

import { EFFORTS, FAMILIES, familyOf, type Effort } from './model'
import { TEMPLATE_PLACEHOLDERS } from './questions'
import { PRICING_AS_OF, hasPrice, knownPriceIds, type Price, type StoredPrice } from './cache'
import type { Refreshed } from './settings'

export const FACTS_KEY = 'facts'
// Anthropic's own sites, subdomains included (platform.claude.com, docs.claude.com, code.claude.com).
export const OFFICIAL_HOSTS = ['anthropic.com', 'claude.com', 'claude.ai'] as const
export const DESCRIPTION_CHARS = 500
export const TEMPLATE_CHARS = 2000
const DAY_MS = 86400000

// One stored fact: where it came from, when, and who set it.
export type Item = { value: unknown; source: string; date: string; by: 'refresh' | 'user'; note?: string }
export type Facts = { items: Record<string, Item>; previous?: Record<string, Item>; updated?: string }

export const emptyFacts = (): Facts => ({ items: {} })

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// What $.store holds, read defensively: anything malformed is dropped.
export const normalizeFacts = (raw: unknown): Facts => {
  if (!record(raw) || !record(raw.items)) return emptyFacts()
  const clean = (items: unknown): Record<string, Item> => {
    const out: Record<string, Item> = {}
    if (!record(items)) return out
    for (const [id, item] of Object.entries(items)) {
      if (record(item) && 'value' in item && typeof item.source === 'string' && typeof item.date === 'string' && (item.by === 'refresh' || item.by === 'user')) {
        out[id] = { value: item.value, source: item.source, date: item.date, by: item.by, ...(typeof item.note === 'string' ? { note: item.note } : {}) }
      }
    }
    return out
  }
  return { items: clean(raw.items), ...(raw.previous !== undefined ? { previous: clean(raw.previous) } : {}), ...(typeof raw.updated === 'string' ? { updated: raw.updated } : {}) }
}

const isPrice = (v: unknown): v is Price => record(v) && ['input', 'output', 'read', 'write5m', 'write1h'].every(k => typeof v[k] === 'number' && Number.isFinite(v[k]) && (v[k] as number) >= 0)

// The prices stored, by model id, as cache.ts reads them.
export const priceLayer = (facts: Facts): Record<string, StoredPrice> => {
  const out: Record<string, StoredPrice> = {}
  for (const [id, item] of Object.entries(facts.items)) {
    if (!id.startsWith('price:') || !record(item.value) || !isPrice(item.value.base)) continue
    out[id.slice('price:'.length)] = { base: item.value.base, ...(isPrice(item.value.above100k) ? { above100k: item.value.above100k } : {}) }
  }
  return out
}

// The descriptions and the question wording stored, under the setting names they replace.
export const factValues = (facts: Facts): Refreshed => {
  const out: Record<string, string> = {}
  for (const [id, item] of Object.entries(facts.items)) {
    if (typeof item.value !== 'string') continue
    if (id.startsWith('tier:')) out[`model_${id.slice(5)}`] = item.value
    else if (id.startsWith('effort:')) out[`effort_${id.slice(7)}`] = item.value
    else if (id === 'template:feasible') out.feasible_template = item.value
  }
  return out
}

// ---- validation

export type Input = {
  source?: unknown
  prices?: unknown
  tiers?: unknown
  efforts?: unknown
  feasible_template?: unknown
  effort_support?: unknown
}
export type Context = {
  now: string
  // Setting names the person set themself (model_haiku, effort_high ...): left alone.
  userSet: (name: string) => boolean
}
export type Checked = { ok: true; items: Record<string, Item>; skipped: string[] } | { ok: false; errors: string[] }

// A description says what a tier can do, never what it is reserved for.
const RESERVED = /\b(reserved for|only for|only suited|only suitable|exclusively for|solely for|designed only)\b/i
const CAN = /\b(can|handles?|able to|capable)\b/i

export const officialSource = (source: unknown): string | undefined => {
  if (typeof source !== 'string') return undefined
  try {
    const url = new URL(source)
    const host = url.hostname.toLowerCase()
    return url.protocol === 'https:' && OFFICIAL_HOSTS.some(d => host === d || host.endsWith(`.${d}`)) ? url.toString() : undefined
  } catch {
    return undefined
  }
}

const near = (value: number, target: number, tolerance: number) => Math.abs(value - target) <= target * tolerance

// One price object (per million tokens). The cache read price is a share of input;
// the cache writes are fixed multiples of it. Absent writes are derived.
const checkPrice = (label: string, v: unknown, errors: string[]): Price | undefined => {
  if (!record(v)) { errors.push(`${label}: expected an object with input, output and cache_read`); return undefined }
  const { input, output, cache_read: read, cache_write_5m: w5, cache_write_1h: w1 } = v as Record<string, unknown>
  const num = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
  if (!num(input) || input <= 0 || input > 100) { errors.push(`${label}: input must be a number above 0 and at most 100 (USD per million tokens)`); return undefined }
  if (!num(output) || output < input || output > 500) { errors.push(`${label}: output must be at least the input price and at most 500`); return undefined }
  if (!num(read) || read < input * 0.04 || read > input * 0.16) { errors.push(`${label}: cache_read must be about 5% to 15% of input`); return undefined }
  if (w5 !== undefined && (!num(w5) || !near(w5, input * 1.25, 0.02))) { errors.push(`${label}: cache_write_5m must be 1.25 x input`); return undefined }
  if (w1 !== undefined && (!num(w1) || !near(w1, input * 2, 0.02))) { errors.push(`${label}: cache_write_1h must be 2 x input`); return undefined }
  return { input, output, read, write5m: input * 1.25, write1h: input * 2 }
}

const checkText = (label: string, v: unknown, errors: string[], tier: boolean): string | undefined => {
  if (typeof v !== 'string' || !v.trim()) { errors.push(`${label}: expected text`); return undefined }
  const text = v.replace(/\s+/g, ' ').trim()
  if (text.length > DESCRIPTION_CHARS) { errors.push(`${label}: at most ${DESCRIPTION_CHARS} characters (got ${text.length})`); return undefined }
  if (RESERVED.test(text)) { errors.push(`${label}: say what it can do, not what it is reserved for or only for`); return undefined }
  if (tier && !CAN.test(text)) { errors.push(`${label}: a tier description must say what the tier can do ("can", "handles", "able to")`); return undefined }
  return text
}

const checkTemplate = (v: unknown, errors: string[]): string | undefined => {
  if (typeof v !== 'string' || !v.trim()) { errors.push('feasible_template: expected text'); return undefined }
  const text = v.trim()
  if (text.length > TEMPLATE_CHARS) { errors.push(`feasible_template: at most ${TEMPLATE_CHARS} characters (got ${text.length})`); return undefined }
  const allowed = new Set<string>(TEMPLATE_PLACEHOLDERS)
  const unknown = [...text.matchAll(/\{([^{}]*)\}/g)].map(m => m[1]!).filter(name => !allowed.has(name))
  if (unknown.length > 0) { errors.push(`feasible_template: unknown placeholder {${unknown[0]}}; allowed ${TEMPLATE_PLACEHOLDERS.map(p => `{${p}}`).join(' ')}`); return undefined }
  if (!text.includes('{description}') || !text.includes('{effortDescription}')) { errors.push('feasible_template: it must contain {description} and {effortDescription}'); return undefined }
  return text
}

const modelId = (id: string) => /^claude-[a-z0-9.-]+$/.test(id) && familyOf(id) !== undefined && !/1m|fast|plan/i.test(id)

// Everything in one call is checked first; a single error stores nothing.
export const checkInput = (input: Input, current: Facts, ctx: Context): Checked => {
  const errors: string[] = []
  const items: Record<string, Item> = {}
  const skipped: string[] = []
  const source = officialSource(input.source)
  if (!source) errors.push(`source: an https URL on ${OFFICIAL_HOSTS.join(', ')} (or a subdomain) is required`)
  const put = (id: string, value: unknown, note?: string) => {
    if (source) items[id] = { value, source, date: ctx.now, by: 'refresh', ...(note ? { note } : {}) }
  }

  if (input.prices !== undefined) {
    if (!record(input.prices) || Object.keys(input.prices).length === 0 || Object.keys(input.prices).length > 30) errors.push('prices: an object of 1 to 30 models')
    else for (const [id, raw] of Object.entries(input.prices)) {
      if (!modelId(id)) { errors.push(`prices.${id}: not a known model id (claude-<haiku|sonnet|opus|fable>-…)`); continue }
      if (current.items[`price:${id}`]?.by === 'user') { skipped.push(`price:${id} (you set it)`); continue }
      const body = record(raw) ? raw : undefined
      const base = checkPrice(`prices.${id}`, body, errors)
      const above = body && body.above_100k !== undefined ? checkPrice(`prices.${id}.above_100k`, body.above_100k, errors) : undefined
      if (base) put(`price:${id}`, { base, ...(above ? { above100k: above } : {}) })
    }
  }
  if (input.tiers !== undefined) {
    if (!record(input.tiers)) errors.push('tiers: an object of family to description')
    else for (const [family, raw] of Object.entries(input.tiers)) {
      if (!(FAMILIES as readonly string[]).includes(family)) { errors.push(`tiers.${family}: unknown family (${FAMILIES.join(', ')})`); continue }
      if (ctx.userSet(`model_${family}`)) { skipped.push(`tier:${family} (you set it)`); continue }
      const text = checkText(`tiers.${family}`, raw, errors, true)
      if (text) put(`tier:${family}`, text)
    }
  }
  if (input.efforts !== undefined) {
    if (!record(input.efforts)) errors.push('efforts: an object of effort level to description')
    else for (const [level, raw] of Object.entries(input.efforts)) {
      if (!(EFFORTS as readonly string[]).includes(level)) { errors.push(`efforts.${level}: unknown level (${EFFORTS.join(', ')})`); continue }
      if (ctx.userSet(`effort_${level}`)) { skipped.push(`effort:${level} (you set it)`); continue }
      const text = checkText(`efforts.${level}`, raw, errors, false)
      if (text) put(`effort:${level}`, text, 'documented, unverified')
    }
  }
  if (input.feasible_template !== undefined) {
    const text = checkTemplate(input.feasible_template, errors)
    if (text) put('template:feasible', text)
  }
  if (input.effort_support !== undefined) {
    if (!record(input.effort_support)) errors.push('effort_support: an object of model id to a list of effort levels')
    else for (const [id, raw] of Object.entries(input.effort_support)) {
      const levels = Array.isArray(raw) ? raw.filter((l): l is Effort => typeof l === 'string' && (EFFORTS as readonly string[]).includes(l)) : []
      if (!modelId(id) || !Array.isArray(raw) || levels.length !== raw.length || levels.length === 0) { errors.push(`effort_support.${id}: a known model id and a list of effort levels`); continue }
      // Documented, not verified: routing still learns what a model takes from the engine.
      put(`support:${id}`, levels, 'documented, unverified')
    }
  }
  if (Object.keys(items).length === 0 && skipped.length === 0 && errors.length === 0) errors.push('nothing to store: give prices, tiers, efforts, feasible_template or effort_support')
  return errors.length > 0 ? { ok: false, errors } : { ok: true, items, skipped }
}

// ---- changes

// The new facts, keeping the previous ones for a rollback.
export const applyItems = (facts: Facts, items: Record<string, Item>, now: string): Facts => ({ items: { ...facts.items, ...items }, previous: facts.items, updated: now })

// The person's own price, which a refresh leaves alone.
export const userPrice = (facts: Facts, id: string, input: number, output: number, read: number | undefined, now: string): Facts => {
  const base: Price = { input, output, read: read ?? input * 0.1, write5m: input * 1.25, write1h: input * 2 }
  return { items: { ...facts.items, [`price:${id}`]: { value: { base }, source: 'set by you', date: now, by: 'user' } }, previous: facts.items, updated: facts.updated }
}

// Swaps the stored facts with the ones before the last change (a second rollback undoes the first).
export const rollback = (facts: Facts): Facts | undefined =>
  facts.previous ? { items: facts.previous, previous: facts.items, updated: facts.updated } : undefined

const show = (item: Item | undefined): string => {
  if (!item) return '(none)'
  const v = item.value as Record<string, unknown>
  if (record(v) && record(v.base)) { const b = v.base as unknown as Price; return `in ${b.input} / out ${b.output} / read ${b.read}${record(v.above100k) ? ' (+ rate above 100k)' : ''}` }
  return typeof item.value === 'string' ? `"${item.value.length > 70 ? `${item.value.slice(0, 67)}...` : item.value}"` : JSON.stringify(item.value)
}

// A readable diff of what a change did.
export const diffText = (before: Record<string, Item>, after: Record<string, Item>): string[] => {
  const lines: string[] = []
  for (const id of Object.keys(after).sort()) {
    const was = before[id], now = after[id]!
    if (!was) lines.push(`+ ${id}: ${show(now)}`)
    else if (JSON.stringify(was.value) !== JSON.stringify(now.value)) lines.push(`~ ${id}: ${show(was)} -> ${show(now)}`)
  }
  for (const id of Object.keys(before).sort()) if (!after[id]) lines.push(`- ${id}: ${show(before[id])}`)
  return lines
}

export const describeItems = (facts: Facts): string[] =>
  Object.entries(facts.items).sort(([a], [b]) => a.localeCompare(b)).map(([id, item]) =>
    `${id}: ${show(item)} · ${item.by === 'user' ? 'set by you' : item.source} · ${item.date.slice(0, 10)}${item.note ? ` · ${item.note}` : ''}`)

// ---- the reminder

export type Reminder = { reasons: string[]; lines: string[] }

// When to suggest a refresh, from what is seen locally only (never the network): a
// listed family or a learned answering model with no price, or facts older than
// `staleDays`. Reasons are names and numbers, never prompt text.
export const reminderFor = (seen: { families: readonly string[]; ids: readonly string[] }, facts: Facts, now: number, staleDays: number): Reminder => {
  const reasons: string[] = []
  const lines: string[] = []
  for (const id of seen.ids) {
    if (!hasPrice(id)) { reasons.push(`no-price:${id}`); lines.push(`${id} has no price (estimated from its family's latest known one)`) }
  }
  for (const family of seen.families) {
    if (!knownPriceIds().some(id => familyOf(id) === family)) { reasons.push(`no-price-family:${family}`); lines.push(`${family} is listed by Claude Code but has no price`) }
  }
  const since = Date.parse(facts.updated ?? `${PRICING_AS_OF}T00:00:00Z`)
  const days = Number.isFinite(since) ? Math.floor((now - since) / DAY_MS) : undefined
  if (days !== undefined && days > staleDays) {
    reasons.push(`stale:${days}d`)
    lines.push(`prices and descriptions are ${days} days old (${facts.updated ? 'last refresh' : `built-in snapshot of ${PRICING_AS_OF}`}; reminder after ${staleDays})`)
  }
  return { reasons, lines }
}

export const REFRESH_COMMAND = '/jev-router:refresh-models'
