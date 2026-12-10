import { describe, expect, test } from 'bun:test'
import { connectorAskingForSettings, transcriptOf } from './transcript.ts'

const assistant = (parts: unknown[]) => ({ id: 'a1', role: 'assistant', parts })

describe('the transcript of a conversation', () => {
  test("lists the assistant's tool calls, typed and dynamic, errorText when present, and its texts, not the user's", () => {
    const messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Build it' }] },
      assistant([
        { type: 'step-start' },
        { type: 'tool-get_project', state: 'output-available', input: {}, output: { connectors: [] } },
        {
          type: 'dynamic-tool',
          toolName: 'run_query',
          state: 'output-error',
          input: { sql: 'select 1' },
          errorText: 'syntax error near select',
        },
        { type: 'text', text: 'Done.' },
      ]),
    ]

    expect(transcriptOf(messages)).toEqual({
      calls: [
        { tool: 'get_project', state: 'output-available', input: {}, output: { connectors: [] } },
        {
          tool: 'run_query',
          state: 'output-error',
          input: { sql: 'select 1' },
          output: undefined,
          errorText: 'syntax error near select',
        },
      ],
      texts: ['Done.'],
    })
  })
})

describe('the connector asking for settings', () => {
  const testCall = (id: string, status: string) => ({
    tool: 'test_connector',
    state: 'output-available',
    input: { id },
    output: { status },
  })

  test('is the one whose last test stopped at needs_settings', () => {
    expect(connectorAskingForSettings([testCall('weatherly', 'needs_settings')])).toBe('weatherly')
  })

  test('is none when the last test went past needs_settings', () => {
    expect(
      connectorAskingForSettings([testCall('weatherly', 'needs_settings'), testCall('weatherly', 'tested')]),
    ).toBeNull()
    expect(connectorAskingForSettings([])).toBeNull()
  })
})
