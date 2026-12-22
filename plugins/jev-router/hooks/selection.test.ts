import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { FAKE_KEY, LEARNED_ALL, PROMPT, jevAnswer, memoryStore, world } from './testkit'

const begin = async ($: Engine, id = 't1', text = PROMPT) => {
  await $.prompt.submit({ text, asUser: true })
  await $.turn.start({ text, turnId: id })
}
const jev = (feasible: Record<string, number> = {}) => (q: Record<string, unknown>) => ({ status: 200, body: jevAnswer(feasible, q) })

describe('the status line says what Jev chose', () => {
  test('model routing off: the line says so', { options: { typesafe_api_key: FAKE_KEY, write_log: true, model_routing: 'off' } }, async ($, on) => {
    mock.clock(on); memoryStore(on)
    const w = world(on, jev())
    await begin($)
    expect(w.status.at(-1)).toBe('jev: model off')
  })

  test('model routing on: the line names the pair Jev chose', { options: { typesafe_api_key: FAKE_KEY, write_log: true, model_routing: 'on' } }, async ($, on) => {
    mock.clock(on); memoryStore(on, LEARNED_ALL)
    const w = world(on, jev({ 'haiku::low': 0.9 }))
    await begin($)
    expect(w.status.at(-1)).toBe('jev: model haiku/low')
  })

  test('a Jev error shows as one', { options: { typesafe_api_key: FAKE_KEY, write_log: true, model_routing: 'on' } }, async ($, on) => {
    mock.clock(on); memoryStore(on, LEARNED_ALL)
    const w = world(on, () => ({ status: 500, body: {} }))
    await begin($)
    expect(w.status.at(-1)).toContain('Jev error: jev http 500')
  })
})

describe('a line in the conversation', () => {
  const OPTIONS = { typesafe_api_key: FAKE_KEY, write_log: true, model_routing: 'on' }
  test('says what Jev chose, as a notice the model does not read', { options: OPTIONS }, async ($, on) => {
    mock.clock(on); memoryStore(on, LEARNED_ALL)
    const session = mock.session(on)
    world(on, jev({ 'haiku::low': 0.9 }))
    await begin($)
    const rows = session.appended().map(r => r.message as { type: string; content: { text: string }[] })
    expect(rows.at(-1)).toMatchObject({ type: 'system', content: [{ text: 'jev-router: model haiku/low' }] })
  })
  test('chat_notice off adds nothing', { options: { ...OPTIONS, chat_notice: false } }, async ($, on) => {
    mock.clock(on); memoryStore(on, LEARNED_ALL)
    const session = mock.session(on)
    world(on, jev({ 'haiku::low': 0.9 }))
    await begin($)
    expect(session.appended()).toHaveLength(0)
  })
})

describe('the status line says why nothing works', () => {
  test('with no API key it says so, on every message', { options: { typesafe_api_key: '', write_log: true, model_routing: 'on' } }, async ($, on) => {
    mock.clock(on); memoryStore(on)
    const w = world(on, jev())
    await begin($)
    expect(w.status.at(-1)).toContain('not working: no TypeSafe API key')
  })
  test('with the router disabled it says so', { options: { typesafe_api_key: FAKE_KEY, enabled: false, write_log: true } }, async ($, on) => {
    mock.clock(on); memoryStore(on)
    const w = world(on, jev())
    await begin($)
    expect(w.status.at(-1)).toContain('not working: router disabled')
  })
})
