import { describe, expect, test } from 'bun:test'
import type { AgentUIMessage } from '~/lib/engine'
import { EMPTY_REPLY_ERROR, stepWait, type ToolState, turnErrorMessage } from './turn-progress'

type Part = AgentUIMessage['parts'][number]

const text = (state: 'streaming' | 'done', value = 'Stalled deals by industry:'): Part => ({
  type: 'text',
  text: value,
  state,
})
const note = (state: 'streaming' | 'done'): Part => ({
  type: 'reasoning',
  text: 'Checking the deals table',
  state,
})
const tool = (state: ToolState): Part =>
  ({ type: 'tool-run_query', toolCallId: 'call-1', state, input: { sql: 'select 1' } }) as Part
const stepStart: Part = { type: 'step-start' }

describe('stepWait', () => {
  test('a turn that has shown nothing yet is waiting now', () => {
    expect(stepWait([], true)).toBe('now')
    expect(stepWait([text('streaming', ' ')], true)).toBe('now')
  })

  test('between steps, after a tool or a note is done, the turn is waiting now', () => {
    expect(stepWait([tool('output-available')], true)).toBe('now')
    expect(stepWait([tool('output-error')], true)).toBe('now')
    expect(stepWait([tool('output-available'), note('done')], true)).toBe('now')
  })

  test('a step or text in progress shows the turn moving on its own', () => {
    expect(stepWait([tool('input-streaming')], true)).toBe('none')
    expect(stepWait([tool('input-available')], true)).toBe('none')
    const reporting = { ...tool('output-available'), output: {}, preliminary: true } as Part
    expect(stepWait([reporting], true)).toBe('none')
    expect(stepWait([note('streaming')], true)).toBe('none')
    expect(stepWait([tool('output-available'), text('streaming')], true)).toBe('none')
  })

  test('done text waits briefly before showing thinking, and a new step-start shows it immediately', () => {
    expect(stepWait([tool('output-available'), text('done')], true)).toBe('after-text')
    expect(stepWait([tool('output-available'), text('done'), stepStart], true)).toBe('now')
  })

  test('a finished turn is never waiting', () => {
    expect(stepWait([], false)).toBe('none')
    expect(stepWait([tool('output-available')], false)).toBe('none')
    expect(stepWait([text('done')], false)).toBe('none')
  })
})

describe('turnErrorMessage', () => {
  const assistant = (parts: Part[], error?: string): AgentUIMessage => ({
    id: 'a1',
    role: 'assistant',
    parts,
    ...(error ? { metadata: { error } } : {}),
  })

  test('returns a visible error for a finished assistant turn with no parts, preferring stored metadata.error', () => {
    expect(turnErrorMessage([assistant([], 'Claude Code exited')], false, undefined)).toBe(
      'Claude Code exited',
    )
    expect(turnErrorMessage([assistant([])], false, undefined)).toBe(EMPTY_REPLY_ERROR)
  })

  test('returns the live error message when useChat reports an error, and undefined while streaming or when parts exist', () => {
    expect(turnErrorMessage([assistant([])], false, new Error('stream failed'))).toBe('stream failed')
    expect(turnErrorMessage([assistant([])], false, new Error('{"error":"Bad request"}'))).toBe('Bad request')
    expect(turnErrorMessage([assistant([])], false, new Error('{not json'))).toBe('{not json')
    expect(turnErrorMessage([assistant([])], true, undefined)).toBeUndefined()
    expect(turnErrorMessage([assistant([text('done')])], false, undefined)).toBeUndefined()
  })
})
