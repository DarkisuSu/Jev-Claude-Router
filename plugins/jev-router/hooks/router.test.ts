// Runs under `claude plugin test`: no fs, no network. Jev is answered by the
// test's own `http.fetch` hook; the key below is a placeholder, never a real one.
import { describe, expect, mock, test } from 'claude-code/testing'

import { route } from './router'
import { DEFAULT_FEASIBLE_TEMPLATE, TEMPLATE_PLACEHOLDERS } from './questions'
import { FAKE_KEY, LEARNED_ALL, PROMPT, jevAnswer, logLines, world, type World } from './testkit'

const rounds = (w: World) => logLines(w).filter(r => r.type === 'round')
const options = { typesafe_api_key: FAKE_KEY, write_log: true, model_routing: 'on' }

describe('the router', () => {
  test('Jev is asked only about models: every tier at every effort, nothing else, and the prompt goes on untouched', { options }, async ($, on) => {
    mock.clock(on); mock.store(on, LEARNED_ALL)
    const w = world(on, q => ({ status: 200, body: jevAnswer({ 'sonnet::medium': 0.9 }, q) }))
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(w.fetches.length).toBe(1)
    const questions = Object.keys(JSON.parse(w.fetches[0]!.body).questions)
    expect(questions.length).toBe(15)
    expect(questions.every(id => id.startsWith('feasible::'))).toBe(true)
    expect(w.seen?.text).toBe(PROMPT)
    expect(w.seen?.context).toBeUndefined()
    expect(rounds(w)[0]?.outcome).toBe('judged')
  })

  test('API error: a 500 is logged and the prompt goes on untouched', { options }, async ($, on) => {
    mock.clock(on); mock.store(on, LEARNED_ALL)
    const w = world(on, () => ({ status: 500, body: { error: 'boom' } }))
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(w.seen?.text).toBe(PROMPT)
    expect(w.seen?.context).toBeUndefined()
    expect(rounds(w)[0]?.outcome).toBe('error')
    expect(rounds(w)[0]?.reason).toBe('jev http 500')
  })

  test('API error: a hung request times out and the prompt goes on untouched', { options }, async ($, on) => {
    const clock = mock.clock(on)
    mock.store(on, { ...LEARNED_ALL, advanced: { timeout_ms: 2000 } })
    const w = world(on, () => 'hang')
    const submitted = $.prompt.submit({ text: PROMPT, asUser: true })
    await clock.settle()
    await clock.advance(2500)
    await submitted
    expect(w.seen?.context).toBeUndefined()
    expect(rounds(w)[0]?.reason).toBe('jev timeout')
  })

  test('no key: the router never calls Jev', { options: { write_log: true } }, async ($, on) => {
    mock.clock(on)
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(w.fetches.length).toBe(0)
    expect(rounds(w)[0]?.reason).toBe('no-key')
  })

  test('logging is off by default: nothing is written', { options: { typesafe_api_key: FAKE_KEY, model_routing: 'on' } }, async ($, on) => {
    mock.clock(on); mock.store(on, LEARNED_ALL)
    const w = world(on, q => ({ status: 200, body: jevAnswer({}, q) }))
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(w.fetches.length).toBe(1)
    expect(w.written.size).toBe(0)
  })

  test('removed settings left in the settings file are ignored without a word', { options: { ...options, skill_routing: true, tool_routing: true, escalation: 'on', gate_threshold: 0.9 } }, async ($, on) => {
    mock.clock(on); mock.store(on, LEARNED_ALL)
    const w = world(on, q => ({ status: 200, body: jevAnswer({ 'sonnet::medium': 0.9 }, q) }))
    await $.prompt.submit({ text: PROMPT, asUser: true })
    expect(w.fetches.length).toBe(1)
    expect(rounds(w)[0]?.outcome).toBe('judged')
  })
})

describe('route', () => {
  const now = async () => 0
  const cfg = { model: 'jev-latest', modelFamilies: ['haiku', 'sonnet', 'opus'] }
  const ask = async (config = cfg, answer: (q: Record<string, unknown>) => unknown = q => jevAnswer({ 'haiku::low': 0.8 }, q)) => {
    const bodies: any[] = []
    const send = async (body: string) => {
      bodies.push(JSON.parse(body))
      return { status: 200, text: JSON.stringify(answer(JSON.parse(body).questions)) }
    }
    return { result: await route(PROMPT, config, send, now), bodies }
  }

  test('one request carries a feasibility question for every tier at every effort', async () => {
    const { result, bodies } = await ask()
    expect(bodies.length).toBe(1)
    expect(Object.keys(bodies[0].questions)).toEqual(['haiku', 'sonnet', 'opus'].flatMap(f => ['low', 'medium', 'high', 'xhigh', 'max'].map(e => `feasible::${f}::${e}`)))
    expect(bodies[0].questions['feasible::sonnet::high'].instructions).toContain('sonnet tier at high effort')
    expect(bodies[0].questions['feasible::sonnet::high'].instructions).toContain('not cost')
    expect(result.outcome).toBe('judged')
    expect(result.feasible?.haiku).toEqual({ low: 0.8, medium: 0.1, high: 0.1, xhigh: 0.1, max: 0.1 })
  })

  test('one routable tier still gets all five efforts asked', async () => {
    const { bodies } = await ask({ ...cfg, modelFamilies: ['opus'] })
    expect(Object.keys(bodies[0].questions)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'].map(e => `feasible::opus::${e}`))
  })

  test('no tier to ask about: nothing is sent', async () => {
    const { result, bodies } = await ask({ ...cfg, modelFamilies: [] })
    expect(bodies.length).toBe(0)
    expect(result).toMatchObject({ outcome: 'not-asked', reason: 'no-routable-model' })
  })

  test('a malformed answer is an error, not a pick', async () => {
    const send = async () => ({ status: 200, text: '{"nothing":1}' })
    const result = await route(PROMPT, cfg, send, now)
    expect(result.outcome).toBe('error')
    expect(result.feasible).toBeUndefined()
  })

  test('an answer outside 0 to 1 is dropped, the rest stands', async () => {
    const { result } = await ask(cfg, q => {
      const body: any = jevAnswer({ 'opus::high': 0.7 }, q)
      body.answers['feasible::opus::low'] = { type: 'noul', noul: 7 }
      return body
    })
    expect(result.outcome).toBe('judged')
    expect(result.feasible?.opus?.low).toBeUndefined()
    expect(result.feasible?.opus?.high).toBe(0.7)
  })

  test('a bigger tier is never rated below a smaller one, and the raw answer is kept', async () => {
    const { result } = await ask(cfg, q => jevAnswer({ 'haiku::low': 0.8 }, q))
    expect(result.feasible?.opus?.low).toBe(0.8)
    expect(result.feasibleRaw?.opus?.low).toBe(0.1)
    const raw = await ask({ ...cfg, monotonic: false } as never, q => jevAnswer({ 'haiku::low': 0.8 }, q))
    expect(raw.result.feasible?.opus?.low).toBe(0.1)
  })

  test('the question wording comes from the template, with only its four placeholders filled', async () => {
    expect(TEMPLATE_PLACEHOLDERS).toEqual(['family', 'effort', 'description', 'effortDescription'])
    expect(DEFAULT_FEASIBLE_TEMPLATE).toContain('{family}')
    const { bodies } = await ask({ ...cfg, feasibleTemplate: 'Can {family} at {effort} do it? Tier: {description} Effort: {effortDescription}' } as never)
    expect(bodies[0].questions['feasible::haiku::low'].instructions).toMatch(/^Can haiku at low do it\? Tier: .+ Effort: .+/)
  })
})
