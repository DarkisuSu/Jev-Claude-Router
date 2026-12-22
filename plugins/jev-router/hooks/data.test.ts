import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { FAKE_KEY, memoryStore, world } from './testkit'

const options = { typesafe_api_key: FAKE_KEY, write_log: true, model_routing: 'off' }
// The mocked clock starts at 0, so the plugin's UTC day is 1970-01-01.
const TODAY = '1970-01-01'
const DATA_DIR = 'C:/fakehome/.claude/plugins/data/jev-router-jev-local/logs'
const run = ($: Engine, command: string, args = '') => $.command.run({ command, args } as never).then(r => r.text as string)

describe('local data cleanup', () => {
  test('/jev-log clear today empties only the current UTC log', { options }, async ($, on) => {
    mock.clock(on)
    memoryStore(on)
    const w = world(on, () => ({ status: 200, body: {} }))
    const today = TODAY
    const todayFile = `${DATA_DIR}/${today}.jsonl`
    const olderFile = `${DATA_DIR}/2020-01-01.jsonl`
    w.written.set(todayFile, '{"type":"today"}\n')
    w.written.set(olderFile, '{"type":"older"}\n')

    expect(await run($, 'jev-log', 'clear today')).toContain('cleared the contents of 1 today log file')
    expect(w.written.get(todayFile)).toBe('')
    expect(w.written.get(olderFile)).toContain('older')
  })

  test('/jev-data clear all removes logs and learned data, and keeps settings and model facts', { options }, async ($, on) => {
    mock.clock(on)
    const stored = memoryStore(on, {
      caps: { version: '9.9.9', families: { sonnet: { id: 'claude-sonnet-test', ok: true } } },
      outputs: { medium: [20, 30] },
      turnlen: [2, 3],
      advanced: { max_prompt_chars: 4000 },
      facts: { items: { 'tier:haiku': { value: 'It can do quick work.', source: 'https://platform.claude.com/docs', date: '2026-12-01', by: 'refresh' } } },
    })
    const w = world(on, () => ({ status: 200, body: {} }))
    const log = `${DATA_DIR}/${TODAY}.jsonl`
    w.written.set(log, '{"type":"round"}\n')

    const result = await run($, 'jev-data', 'clear all')
    expect(result).toContain('clear all: logs 1 file')
    expect(result).toContain('model facts were kept')
    expect(w.written.get(log)).toBe('')
    expect(Object.keys(stored).sort()).toEqual(['advanced', 'facts'])
  })

  test('clear learned also drops the saved-tool lists of earlier versions, which nothing reads any more', { options }, async ($, on) => {
    mock.clock(on)
    const stored = memoryStore(on, {
      outputs: { medium: [20] },
      'tools:global': [{ name: 'helper' }],
      'tools:project:other': [{ name: 'project_helper' }],
      advanced: { max_prompt_chars: 4000 },
    })
    world(on, () => ({ status: 200, body: {} }))
    expect(await run($, 'jev-data', 'clear learned')).toContain('cleared 3 learned-data store(s)')
    expect(Object.keys(stored)).toEqual(['advanced'])
  })

  test('the removed clear tools command is refused with the usage line', { options }, async ($, on) => {
    mock.clock(on); memoryStore(on)
    world(on, () => ({ status: 200, body: {} }))
    expect(await run($, 'jev-data', 'clear tools')).toBe('jev-router: /jev-data [status | clear logs [today|all] | clear learned | clear all]')
  })

  test('status describes only data handled by the cleanup commands', { options }, async ($, on) => {
    mock.clock(on)
    memoryStore(on, { caps: { version: '9.9.9', families: { opus: {} } }, outputs: { high: [9] }, turnlen: [1] })
    world(on, () => ({ status: 200, body: {} }))

    const status = await run($, 'jev-data')
    expect(status).toContain('logs: 0 dated file(s)')
    expect(status).toContain('learned: 1 model families, 1 output samples, 1 turn lengths')
    expect(status).toContain('Preserved separately: plugin settings and API key.')
    expect(status).not.toContain('saved tool')
  })
})
