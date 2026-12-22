// Model facts: the checks, the layers a price comes from, the tools and commands,
// and the refresh reminder. No network: the pages are never read here, the skill
// does that; these tests give the tool what a refresh would.
import { describe, expect, mock, test } from 'claude-code/testing'

import { PRICING_AS_OF, hasPrice, priceFor, setStoredPrices } from './cache'
import { OFFICIAL_HOSTS, applyItems, checkInput, diffText, emptyFacts, factValues, normalizeFacts, officialSource, priceLayer, reminderFor, rollback, userPrice, type Checked, type Facts, type Input, type Item } from './facts'
import { FAKE_KEY, LEARNED_ALL, PROMPT, jevAnswer, logLines, memoryStore, world } from './testkit'

const SRC = 'https://platform.claude.com/docs/en/about-claude/pricing'
const NOW = '2026-12-22T00:00:00.000Z'
const free = { now: NOW, userSet: () => false }
const price = { input: 2, output: 10, cache_read: 0.2 }
const ok = (r: Checked) => {
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r
}
const errors = (r: Checked) => (r.ok ? [] : r.errors)

describe('what a refresh may store', () => {
  test('an Anthropic page and a price are accepted; the cache writes are derived when the page gives none', () => {
    const r = ok(checkInput({ source: SRC, prices: { 'claude-sonnet-5-6': price } }, emptyFacts(), free))
    expect(r.items['price:claude-sonnet-5-6']).toMatchObject({ by: 'refresh', source: SRC, date: NOW })
    expect((r.items['price:claude-sonnet-5-6']!.value as any).base).toEqual({ input: 2, output: 10, read: 0.2, write5m: 2.5, write1h: 4 })
  })

  test('the source must be https on an Anthropic domain, subdomains included, and nothing that only looks like one', () => {
    for (const host of OFFICIAL_HOSTS) expect(officialSource(`https://${host}/x`)).toBeDefined()
    for (const sub of ['platform.claude.com', 'docs.claude.com', 'code.claude.com']) expect(officialSource(`https://${sub}/x`)).toBeDefined()
    for (const bad of ['http://claude.com/x', 'https://notclaude.com/x', 'https://claude.com.evil.io/x', 'https://evil.io/claude.com', 'claude.com', undefined, 42]) expect(officialSource(bad)).toBeUndefined()
    expect(errors(checkInput({ source: 'https://example.com/prices', prices: { 'claude-sonnet-5-6': price } }, emptyFacts(), free))[0]).toContain('source')
  })

  test('the numbers are the page\'s to state: only malformed ones, unknown models and a stranger source are refused, and one error stores nothing', () => {
    const bad = (prices: unknown) => errors(checkInput({ source: SRC, prices } as Input, emptyFacts(), free)).join(' | ')
    const good = (prices: unknown) => checkInput({ source: SRC, prices } as Input, emptyFacts(), free)
    // Fable's cache hit is 2.5% of input on the pricing page: not a number to judge.
    const fable = good({ 'claude-fable-5-2': { input: 8, output: 40, cache_read: 0.2 } })
    expect(fable.ok).toBe(true)
    expect((ok(fable).items['price:claude-fable-5-2']!.value as any).base).toEqual({ input: 8, output: 40, read: 0.2, write5m: 10, write1h: 16 })
    // A cache write the page states is kept as stated, not derived.
    const stated = ok(good({ 'claude-sonnet-5-6': { ...price, cache_write_5m: 3, cache_write_1h: 5 } }))
    expect((stated.items['price:claude-sonnet-5-6']!.value as any).base).toMatchObject({ write5m: 3, write1h: 5 })
    expect(good({ 'claude-sonnet-5-6': { ...price, output: 1, cache_read: 1.5, input: 900 } }).ok).toBe(true)
    expect(bad({ 'claude-sonnet-5-6': { ...price, input: 0 } })).toContain('input')
    expect(bad({ 'claude-sonnet-5-6': { ...price, output: -1 } })).toContain('output')
    expect(bad({ 'claude-sonnet-5-6': { ...price, cache_read: 'cheap' } })).toContain('cache_read')
    expect(bad({ 'claude-sonnet-5-6': { ...price, cache_write_5m: 0 } })).toContain('cache_write_5m')
    expect(bad({ 'gpt-5': price })).toContain('not a known model id')
    expect(bad({ 'claude-mystery-1': price })).toContain('not a known model id')
    expect(bad({ 'claude-sonnet-5-6[1m]': price })).toContain('not a known model id')
    expect(bad({})).toContain('1 to 30')
    const mixed = checkInput({ source: SRC, prices: { 'claude-sonnet-5-6': price, 'claude-opus-5-6': { ...price, cache_read: 'x' } } } as any, emptyFacts(), free)
    expect(mixed.ok).toBe(false)
  })

  test('a second rate above 100k tokens is checked the same way and kept', () => {
    const r = ok(checkInput({ source: SRC, prices: { 'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, above_100k: { input: 0.5, output: 2.5, cache_read: 0.05 } } } }, emptyFacts(), free))
    expect((r.items['price:claude-haiku-5-5']!.value as any).above100k.input).toBe(0.5)
    expect(errors(checkInput({ source: SRC, prices: { 'claude-haiku-5-5': { ...price, above_100k: { input: 1, output: 'x', cache_read: 0.1 } } } } as any, emptyFacts(), free)).join()).toContain('above_100k')
  })

  test('a tier description must say what the tier can do, within 500 characters', () => {
    const tiers = (text: string) => checkInput({ source: SRC, tiers: { haiku: text } }, emptyFacts(), free)
    expect(tiers('It can handle quick, well-bounded edits.').ok).toBe(true)
    expect(errors(tiers('Reserved for simple edits.')).join()).toContain('reserved')
    expect(errors(tiers('It can do small work, but is only for simple tasks.')).join()).toContain('reserved')
    expect(errors(tiers('Fast and cheap.')).join()).toContain('can do')
    expect(errors(tiers(`It can ${'x'.repeat(500)}`)).join()).toContain('500')
    expect(errors(checkInput({ source: SRC, tiers: { gemini: 'It can think.' } }, emptyFacts(), free)).join()).toContain('unknown family')
  })

  test('effort descriptions are stored as documented, unverified; a bad level is refused', () => {
    const r = ok(checkInput({ source: SRC, efforts: { high: 'It reads more of the code and checks its work.' } }, emptyFacts(), free))
    expect(r.items['effort:high']?.note).toBe('documented, unverified')
    expect(errors(checkInput({ source: SRC, efforts: { ultra: 'It tries.' } }, emptyFacts(), free)).join()).toContain('unknown level')
    expect(ok(checkInput({ source: SRC, effort_support: { 'claude-opus-5-6': ['low', 'max'] } }, emptyFacts(), free)).items['support:claude-opus-5-6']?.note).toBe('documented, unverified')
    expect(errors(checkInput({ source: SRC, effort_support: { 'claude-opus-5-6': ['turbo'] } }, emptyFacts(), free)).join()).toContain('effort_support')
  })

  test('the question template may hold only its four placeholders and must keep the two descriptions', () => {
    const t = (feasible_template: string) => checkInput({ source: SRC, feasible_template }, emptyFacts(), free)
    expect(t('Can {family} at {effort} do the request? {description} {effortDescription}').ok).toBe(true)
    expect(errors(t('Can {family} do it? {description} {effortDescription} {secret}')).join()).toContain('{secret}')
    expect(errors(t('Can {family} do it? {description}')).join()).toContain('effortDescription')
    expect(errors(t(`${'x'.repeat(2001)} {description} {effortDescription}`)).join()).toContain('2000')
  })

  test('a value the person set is never overwritten, and is reported as left alone', () => {
    const facts = userPrice(emptyFacts(), 'claude-sonnet-5-6', 3, 15, undefined, NOW)
    const r = ok(checkInput({ source: SRC, prices: { 'claude-sonnet-5-6': price, 'claude-opus-5-6': { input: 4, output: 20, cache_read: 0.4 } }, tiers: { haiku: 'It can do quick work.', opus: 'It can do deep work.' } }, facts, { now: NOW, userSet: name => name === 'model_haiku' }))
    expect(Object.keys(r.items).sort()).toEqual(['price:claude-opus-5-6', 'tier:opus'])
    expect(r.skipped).toEqual(['price:claude-sonnet-5-6 (you set it)', 'tier:haiku (you set it)'])
  })

  test('nothing to store is an error', () => {
    expect(errors(checkInput({ source: SRC }, emptyFacts(), free)).join()).toContain('nothing to store')
  })
})

describe('keeping and undoing a change', () => {
  const item = (value: unknown, by: Item['by'] = 'refresh'): Item => ({ value, source: SRC, date: NOW, by })

  test('a change keeps the previous version, rollback swaps back, and a second rollback redoes it', () => {
    const first = applyItems(emptyFacts(), { 'tier:haiku': item('It can do quick work.') }, NOW)
    const second = applyItems(first, { 'tier:haiku': item('It can do small, bounded work.') }, NOW)
    expect(second.previous).toEqual(first.items)
    const back = rollback(second)!
    expect(back.items['tier:haiku']?.value).toBe('It can do quick work.')
    expect(rollback(back)!.items['tier:haiku']?.value).toBe('It can do small, bounded work.')
    expect(rollback(emptyFacts())).toBeUndefined()
  })

  test('the diff names what was added, changed and removed', () => {
    const before = { 'tier:haiku': item('It can do quick work.'), 'effort:low': item('Little thought.') }
    const after = { 'tier:haiku': item('It can do small work.'), 'price:claude-opus-5-6': item({ base: { input: 4, output: 20, read: 0.4, write5m: 5, write1h: 8 } }) }
    expect(diffText(before, after)).toEqual([
      '+ price:claude-opus-5-6: in 4 / out 20 / read 0.4',
      '~ tier:haiku: "It can do quick work." -> "It can do small work."',
      '- effort:low: "Little thought."',
    ])
  })

  test('stored values are read back defensively; wording and prices feed their own layers', () => {
    expect(normalizeFacts('junk')).toEqual(emptyFacts())
    expect(normalizeFacts({ items: { x: { value: 1 }, 'tier:opus': item('It can plan.') } }).items).toEqual({ 'tier:opus': item('It can plan.') })
    const facts: Facts = { items: { 'tier:opus': item('It can plan.'), 'effort:max': item('Everything.'), 'template:feasible': item('T {description} {effortDescription}'), 'price:claude-opus-5-6': item({ base: { input: 4, output: 20, read: 0.4, write5m: 5, write1h: 8 } }) } }
    expect(factValues(facts)).toEqual({ model_opus: 'It can plan.', effort_max: 'Everything.', feasible_template: 'T {description} {effortDescription}' })
    expect(priceLayer(facts)['claude-opus-5-6']?.base.output).toBe(20)
  })
})

describe('where a price comes from', () => {
  const stored = (id: string, input: number, output: number, above?: [number, number]) => ({ [id]: { base: { input, output, read: input * 0.1, write5m: input * 1.25, write1h: input * 2 }, ...(above ? { above100k: { input: above[0], output: above[1], read: above[0] * 0.1, write5m: above[0] * 1.25, write1h: above[0] * 2 } } : {}) } })

  test('a stored price comes before the built-in snapshot, and the snapshot before an estimate', () => {
    setStoredPrices({})
    expect(priceFor('claude-sonnet-5-5', 1000)?.output).toBe(10)
    setStoredPrices(stored('claude-sonnet-5-5', 3, 15))
    expect(priceFor('claude-sonnet-5-5', 1000)?.output).toBe(15)
    expect(priceFor('claude-sonnet-5-5-20260101', 1000)?.output).toBe(15)
    setStoredPrices({})
    expect(priceFor('claude-sonnet-5-5', 1000)?.estimatedFrom).toBeUndefined()
  })

  test('a stored second rate applies above 100k tokens of context', () => {
    setStoredPrices(stored('claude-haiku-5-6', 0.2, 1, [0.6, 3]))
    expect(priceFor('claude-haiku-5-6', 50000)?.input).toBe(0.2)
    expect(priceFor('claude-haiku-5-6', 150000)?.input).toBe(0.6)
    setStoredPrices({})
  })

  test('a model with no price is costed like the latest known one of its family, and flagged', () => {
    setStoredPrices({})
    expect(priceFor('claude-sonnet-5-9', 1000)).toMatchObject({ output: 10, estimatedFrom: 'claude-sonnet-5-5' })
    expect(priceFor('claude-opus-6', 1000)).toMatchObject({ output: 20, estimatedFrom: 'claude-opus-5-5' })
    expect(priceFor('claude-3-7-sonnet', 1000)?.estimatedFrom).toBe('claude-sonnet-5-5')
    // A stored price counts as known too: the estimate follows the newest of both.
    setStoredPrices(stored('claude-sonnet-5-8', 3, 15))
    expect(priceFor('claude-sonnet-5-9', 1000)).toMatchObject({ output: 15, estimatedFrom: 'claude-sonnet-5-8' })
    setStoredPrices({})
  })

  test('no estimate without a family to estimate from, and none for special variants', () => {
    setStoredPrices({})
    expect(priceFor('claude-fable-5-1', 1000)).toBeUndefined()
    expect(priceFor('claude-mystery-1', 1000)).toBeUndefined()
    expect(priceFor('claude-sonnet-5-9[1m]', 1000)).toBeUndefined()
    expect(priceFor('claude-opus-4', 250000)).toBeUndefined()
    expect(hasPrice('claude-sonnet-5-5-20260101')).toBe(true)
    expect(hasPrice('claude-sonnet-5-9')).toBe(false)
  })
})

describe('when a refresh is suggested', () => {
  const DAY = 86400000
  const snapshotDay = Date.parse(`${PRICING_AS_OF}T00:00:00Z`)
  const seen = (ids: string[] = [], families: string[] = []) => ({ ids, families })

  test('a model seen with no price names itself; a priced one and a family with prices do not', () => {
    setStoredPrices({})
    const r = reminderFor(seen(['claude-sonnet-5-9', 'claude-sonnet-5-5'], ['sonnet', 'fable']), emptyFacts(), snapshotDay, 30)
    expect(r.reasons).toEqual(['no-price:claude-sonnet-5-9', 'no-price-family:fable'])
    expect(r.lines[0]).toContain('claude-sonnet-5-9 has no price')
  })

  test('facts older than the set number of days suggest it; a fresh refresh does not', () => {
    setStoredPrices({})
    expect(reminderFor(seen(), emptyFacts(), snapshotDay + 10 * DAY, 30).reasons).toEqual([])
    expect(reminderFor(seen(), emptyFacts(), snapshotDay + 40 * DAY, 30).reasons).toEqual(['stale:40d'])
    const refreshed: Facts = { items: {}, updated: new Date(snapshotDay + 40 * DAY).toISOString() }
    expect(reminderFor(seen(), refreshed, snapshotDay + 45 * DAY, 30).reasons).toEqual([])
    expect(reminderFor(seen(), refreshed, snapshotDay + 45 * DAY, 3).reasons).toEqual(['stale:5d'])
  })

  test('a stored price answers the unknown model', () => {
    setStoredPrices({ 'claude-sonnet-5-9': { base: { input: 2, output: 10, read: 0.2, write5m: 2.5, write1h: 4 } } })
    expect(reminderFor(seen(['claude-sonnet-5-9']), emptyFacts(), snapshotDay, 30).reasons).toEqual([])
    setStoredPrices({})
  })
})

// ---- through the plugin

const options = { typesafe_api_key: FAKE_KEY, write_log: true, model_routing: 'on' }
const learned = (id: string) => ({ caps: { ...LEARNED_ALL.caps, families: { ...LEARNED_ALL.caps.families, sonnet: { id, ok: true, effort: true, at: '' } } } })
const text = (r: unknown) => (typeof r === 'string' ? r : String((r as { result?: unknown }).result ?? (r as { text?: unknown }).text ?? JSON.stringify(r)))
const SET = 'mcp__jev-router__set_model_facts'
const GET = 'mcp__jev-router__get_model_facts'
const run = ($: any, args: string) => $.command.run({ command: 'jev-model', args }).then((r: { text: string }) => r.text)
// The hooks beneath the plugin go in before the test first uses $; the returned function starts a session.
const beneath = (on: any) => {
  on('tool.register', (_: unknown, e: { name: string }) => ({ value: { tool: e.name } }) as never)
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  return ($: any) => $.session.start({ cwd: 'C:/fakeproject' } as never)
}

describe('the set_model_facts tool', () => {
  test('stores what a refresh read, shows a diff, and the stored wording and price take effect at once', { options }, async ($, on) => {
    mock.clock(on); const saved = memoryStore(on, LEARNED_ALL)
    const w = world(on, q => ({ status: 200, body: jevAnswer({ 'haiku::low': 0.9 }, q) }))
    const out = text(await $.tool.call({ tool: SET, source: SRC, prices: { 'claude-sonnet-5-6': price }, tiers: { haiku: 'It can run precisely described, small edits.' }, feasible_template: 'Would {family} at {effort} manage the request? {description} {effortDescription}' } as never))
    expect(out).toContain('stored 3 item(s)')
    expect(out).toContain('+ price:claude-sonnet-5-6')
    expect(out).toContain('proposals')
    expect(Object.keys((saved.facts as Facts).items).sort()).toEqual(['price:claude-sonnet-5-6', 'template:feasible', 'tier:haiku'])
    expect(logLines(w).find(l => l.type === 'facts')).toMatchObject({ via: 'refresh', skipped: 0 })
    expect(logLines(w).find(l => l.type === 'facts')?.stored).toHaveLength(3)
    await $.prompt.submit({ text: PROMPT, asUser: true })
    const q = JSON.parse(w.fetches[0]!.body).questions['feasible::haiku::low'].instructions
    expect(q).toMatch(/^Would haiku at low manage the request\? It can run precisely described, small edits\. /)
    setStoredPrices({})
  })

  test('a bad call is explained and stores nothing', { options }, async ($, on) => {
    mock.clock(on); const saved = memoryStore(on, LEARNED_ALL)
    world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const out = text(await $.tool.call({ tool: SET, source: 'https://example.com/p', tiers: { haiku: 'Reserved for tiny edits.' } } as never))
    expect(out).toContain('nothing was stored')
    expect(out).toContain('source')
    expect(out).toContain('reserved')
    expect(saved.facts).toBeUndefined()
  })

  test('what the person set with /jev-model set or facts price is left alone, and the result says so', { options }, async ($, on) => {
    mock.clock(on); const saved = memoryStore(on, { ...LEARNED_ALL, advanced: { model_haiku: 'My own words about Haiku.' } })
    world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    expect(await run($, 'facts price claude-sonnet-5-6 3 15')).toContain('set by you')
    const out = text(await $.tool.call({ tool: SET, source: SRC, prices: { 'claude-sonnet-5-6': price, 'claude-opus-5-6': { input: 4, output: 20, cache_read: 0.4 } }, tiers: { haiku: 'It can do quick work.' } } as never))
    expect(out).toContain('Left alone: price:claude-sonnet-5-6 (you set it), tier:haiku (you set it)')
    expect(((saved.facts as Facts).items['price:claude-sonnet-5-6']!.value as any).base.output).toBe(15)
    expect((saved.facts as Facts).items['price:claude-opus-5-6']).toBeDefined()
    setStoredPrices({})
  })

  test('get_model_facts tells what is missing: models seen without a price, the snapshot and what is stored', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, learned('claude-sonnet-5-9'))
    world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const start = beneath(on)
    await start($)
    const facts = JSON.parse(text(await $.tool.call({ tool: GET } as never)))
    expect(facts.models_without_price).toEqual(['claude-sonnet-5-9'])
    expect(facts.builtin_snapshot).toBe(PRICING_AS_OF)
    expect(facts.models_priced).toContain('claude-opus-5-5')
    expect(facts.tier_descriptions.haiku).toContain('smallest')
    expect(facts.stored).toEqual({})
  })
})

describe('/jev-model facts', () => {
  test('lists items with source, date and who set them; rollback and clear work', { options }, async ($, on) => {
    mock.clock(on); const saved = memoryStore(on, LEARNED_ALL)
    world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    expect(await run($, 'facts')).toContain('nothing stored')
    await $.tool.call({ tool: SET, source: SRC, tiers: { haiku: 'It can do quick work.' } } as never)
    await $.tool.call({ tool: SET, source: SRC, tiers: { haiku: 'It can do small, bounded work.' } } as never)
    const list = await run($, 'facts')
    expect(list).toContain('tier:haiku: "It can do small, bounded work." · https://platform.claude.com/docs/en/about-claude/pricing · 1970-01-01')
    expect(await run($, 'facts rollback')).toContain('went back')
    expect(((saved.facts as Facts).items['tier:haiku']!).value).toBe('It can do quick work.')
    expect(await run($, 'facts clear')).toContain('cleared')
    expect(saved.facts).toBeUndefined()
    expect(await run($, 'facts rollback')).toContain('no earlier version')
    expect(await run($, 'facts bogus')).toContain('/jev-model facts [rollback')
  })

  test('price takes a model and numbers, and refuses nonsense', { options }, async ($, on) => {
    mock.clock(on); const saved = memoryStore(on, LEARNED_ALL)
    world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    expect(await run($, 'facts price gpt-5 1 2')).toContain('/jev-model facts price <model id>')
    expect(await run($, 'facts price claude-sonnet-5-6 5 1')).toContain('/jev-model facts price <model id>')
    expect(await run($, 'facts price claude-sonnet-5-6 3 15 0.3')).toContain('claude-sonnet-5-6 is priced')
    expect((saved.facts as Facts).items['price:claude-sonnet-5-6']).toMatchObject({ by: 'user', source: 'set by you' })
    setStoredPrices({})
  })

  test('refresh points at the skill and never reads the web itself', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, LEARNED_ALL)
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const out = await run($, 'refresh')
    expect(out).toContain('/jev-router:refresh-models')
    expect(w.fetches.length).toBe(0)
  })

  test('stored facts survive a restart: the next session loads the price and the wording', { options }, async ($, on) => {
    mock.clock(on)
    memoryStore(on, { ...learned('claude-sonnet-5-9'), facts: { items: { 'price:claude-sonnet-5-9': { value: { base: { input: 3, output: 15, read: 0.3, write5m: 3.75, write1h: 6 } }, source: SRC, date: NOW, by: 'refresh' }, 'tier:haiku': { value: 'It can do loaded work.', source: SRC, date: NOW, by: 'refresh' } }, updated: NOW } })
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const start = beneath(on)
    await start($)
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(JSON.parse(w.fetches[0]!.body).questions['feasible::haiku::low'].instructions).toContain('It can do loaded work.')
    // The stored price is used, not an estimate (which would be flagged).
    const round = logLines(w).find(l => l.type === 'round')!
    expect(round.candidates.find((c: any) => c.pair === 'sonnet/medium').price).toBeUndefined()
    expect(w.toasts.some(t => t.includes('no price for'))).toBe(false)
  })
})

describe('an estimated price is never silent', () => {
  test('a model with no price is costed like its family, flagged in the log candidates and announced once', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, learned('claude-sonnet-5-9'))
    const w = world(on, q => ({ status: 200, body: jevAnswer({ 'sonnet::medium': 0.9 }, q) }))
    await $.prompt.submit({ text: PROMPT, asUser: true })
    await $.prompt.submit({ text: PROMPT, asUser: true })
    const rounds = logLines(w).filter(l => l.type === 'round')
    expect(rounds[0].candidates.find((c: any) => c.pair === 'sonnet/medium').price).toBe('estimated-from claude-sonnet-5-5')
    expect(rounds[0].candidates.find((c: any) => c.pair === 'opus/medium').price).toBeUndefined()
    expect(w.toasts.filter(t => t.includes('no price for claude-sonnet-5-9'))).toHaveLength(1)
    expect(w.toasts.find(t => t.includes('claude-sonnet-5-9'))).toContain('claude-sonnet-5-5')
  })
})

describe('the refresh reminder', () => {
  const FRESH = { items: {}, updated: '1970-01-01T00:00:00.000Z' }
  const reminders = (w: { toasts: string[] }) => w.toasts.filter(t => t.includes('/jev-router:refresh-models') && !t.includes('costed like'))

  test('a model seen with no price: one toast per session, a line on the status page, one log line of names', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, { ...learned('claude-sonnet-5-9'), facts: FRESH })
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const start = beneath(on)
    await start($)
    await start($)
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(reminders(w)).toHaveLength(1)
    expect(reminders(w)[0]).toContain('claude-sonnet-5-9 has no price')
    const status = await run($, '')
    expect(status).toContain('refresh suggested: claude-sonnet-5-9 has no price')
    expect(status).toContain('Run /jev-router:refresh-models')
    const lines = logLines(w).filter(l => l.type === 'reminder')
    expect(lines).toHaveLength(1)
    expect(lines[0].reasons).toEqual(['no-price:claude-sonnet-5-9'])
    expect(JSON.stringify(lines)).not.toContain(PROMPT)
  })

  test('nothing is suggested while every seen model has a price and the facts are young', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, { ...LEARNED_ALL, facts: FRESH })
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const start = beneath(on)
    await start($)
    expect(reminders(w)).toHaveLength(0)
    expect(await run($, '')).not.toContain('refresh suggested')
  })

  test('old facts suggest it, and the status page says how old', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, { ...LEARNED_ALL, facts: { items: {}, updated: '1969-06-01T00:00:00.000Z' } })
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const start = beneath(on)
    await start($)
    expect(reminders(w)).toHaveLength(1)
    expect(reminders(w)[0]).toMatch(/\d+ days old/)
    expect(await run($, '')).toMatch(/refresh suggested: prices and descriptions are \d+ days old/)
  })

  test('facts_stale_days sets the age, and a young snapshot stays quiet', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, { ...LEARNED_ALL, facts: { items: {}, updated: '1969-12-01T00:00:00.000Z' }, advanced: { facts_stale_days: 365 } })
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const start = beneath(on)
    await start($)
    expect(reminders(w)).toHaveLength(0)
  })

  test('refresh_reminder off silences the toast and the status line, though routing carries on', { options: { ...options, refresh_reminder: false } }, async ($, on) => {
    mock.clock(on); memoryStore(on, { ...learned('claude-sonnet-5-9'), facts: { items: {}, updated: '1969-01-01T00:00:00.000Z' } })
    const w = world(on, q => ({ status: 200, body: jevAnswer({ 'haiku::low': 0.9 }, q) }))
    const start = beneath(on)
    await start($)
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(reminders(w)).toHaveLength(0)
    expect(logLines(w).some(l => l.type === 'reminder')).toBe(false)
    expect(w.fetches.length).toBe(1)
  })

  test('a refresh that prices the model clears the reminder', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, { ...learned('claude-sonnet-5-9'), facts: FRESH })
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const start = beneath(on)
    await start($)
    expect(reminders(w)).toHaveLength(1)
    expect(await run($, '')).toContain('refresh suggested')
    await $.tool.call({ tool: SET, source: SRC, prices: { 'claude-sonnet-5-9': price } } as never)
    expect(await run($, '')).not.toContain('refresh suggested')
    setStoredPrices({})
  })

  test('the reminder never touches the network and never blocks routing', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on, { ...learned('claude-sonnet-5-9'), facts: FRESH })
    const w = world(on, q => ({ status: 200, body: jevAnswer({ 'haiku::low': 0.9 }, q) }))
    const start = beneath(on)
    await start($)
    expect(w.fetches.length).toBe(0)
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(w.fetches.length).toBe(1)
    expect(w.fetches[0]!.url).toContain('typesafe.ai')
  })
})

describe('settings from earlier versions', () => {
  test('are ignored without an error, and the status page says so once', { options: { ...options, skill_routing: true, tool_routing: true, escalation: 'on' } }, async ($, on) => {
    mock.clock(on); memoryStore(on, { ...LEARNED_ALL, advanced: { shortlist_size: 3, jev_model: 'jev-latest' } })
    world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    const start = beneath(on)
    await start($)
    const status = await run($, '')
    expect(status).toContain('ignored settings from versions before 0.8.0')
    expect(status).toContain('skill_routing, tool_routing, escalation')
    expect(status).toContain('shortlist_size')
    expect(status).not.toContain('jev_model')
  })
})
