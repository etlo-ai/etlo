import { afterEach, describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, STOCK_THEME, type Theme } from '@etlo/theme'
import { MockLanguageModelV4 } from 'ai/test'
import { cleanup, demoEngine, openTestEngine } from '../testing/harness.ts'
import { converse, step, toolOutput, user, userTexts } from './agent-fixtures.ts'
import type { ThemesInUse } from './theme-tools.ts'

afterEach(cleanup)

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!

const IN_CLAY: ThemesInUse = { appearance: 'light', light: CLAY, dark: CLAY }

function offeredTheme(changes: Record<string, unknown> = {}) {
  return {
    version: 1,
    workingOut: 1,
    id: 'dracula',
    name: 'Dracula',
    seeds: { accent: '#bd93f9', contrast: 50 },
    dark: { seeds: { background: '#282a36' }, colors: {} },
    ...changes,
  }
}

function recordingModel(script: ReturnType<typeof step>[]) {
  const calls: { system: string; tools: string[]; prompt: unknown }[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      const system = options.prompt.find((message) => message.role === 'system')
      calls.push({
        system: system?.role === 'system' ? system.content : '',
        tools: (options.tools ?? []).map((offered) => offered.name),
        prompt: options.prompt,
      })
      return script[calls.length - 1]!
    },
  })
  return { model, calls }
}

async function proposed(sent: unknown) {
  const { model, calls } = recordingModel([
    step({ tool: 'propose_theme', input: { theme: sent } }),
    step({ text: 'Here it is.' }),
  ])
  const engine = await openTestEngine({ languageModel: async () => model })
  await converse(engine, { messages: [user('Make it look like Dracula')], themes: IN_CLAY })
  return toolOutput(calls[1]!.prompt, 'propose_theme').value as Record<string, unknown>
}

describe('which turns get the theme tools', () => {
  test('a message from an app that keeps themes gets both, and one without gets neither', async () => {
    const { model, calls } = recordingModel([step({ text: 'Hi.' }), step({ text: 'Hi.' })])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Hi')], themes: IN_CLAY })
    await converse(engine, { messages: [user('Hi')] })

    expect(calls[0]!.tools).toContain('theme_reference')
    expect(calls[0]!.tools).toContain('propose_theme')
    expect(calls[1]!.tools).not.toContain('theme_reference')
    expect(calls[1]!.tools).not.toContain('propose_theme')
  })

  test("the dashboard editor's agent gets them beside the editor's tools", async () => {
    const { model, calls } = recordingModel([step({ text: 'Hi.' })])
    const engine = await demoEngine({ languageModel: async () => model })

    await converse(engine, { dashboardId: 'sales', editor: {}, messages: [user('Hi')], themes: IN_CLAY })

    expect(calls[0]!.tools).toContain('propose_theme')
    expect(calls[0]!.tools).toContain('update_block')
    expect(calls[0]!.tools).not.toContain('save_dashboard')
    expect(calls[0]!.system).toContain('Themes:')
  })
})

describe('a theme the agent proposes', () => {
  test('is read and answered with the theme and, per variant, the roles adjusted to read', async () => {
    const answer = await proposed(
      offeredTheme({
        dark: { seeds: { background: '#282a36' }, colors: { 'card-foreground': '#30323e' } },
      }),
    )

    expect(answer.proposed).toBe(true)
    expect((answer.theme as Theme).id).toBe('dracula')
    const adjusted = answer.adjusted as Record<string, { role: string; picked: string }[]>
    expect(Object.keys(adjusted)).toEqual(['dark'])
    expect(adjusted.dark!.find((role) => role.role === 'card-foreground')?.picked).toBe('#30323e')
  })

  test('with seeds, fonts and a radius reads', async () => {
    const answer = await proposed(offeredTheme({ fonts: { interface: 'Inter' }, radius: 4 }))
    expect(answer.proposed).toBe(true)
    expect((answer.theme as Theme).radius).toBe(4)
  })

  test('is refused naming the key of an unknown key, an unreadable color and a missing seed', async () => {
    const answer = await proposed(
      offeredTheme({
        css: '@import "https://x.test/a.css";',
        seeds: { contrast: 50 },
        dark: { seeds: { background: '#282a36' }, colors: { card: 'reddish' } },
      }),
    )

    expect(answer.proposed).toBe(false)
    const problems = answer.problems as { key: string; message: string }[]
    expect(problems.map((problem) => problem.key).sort()).toEqual(['css', 'dark.colors.card', 'seeds.accent'])
    for (const problem of problems) expect(problem.message.startsWith(problem.key)).toBe(true)
  })
})

describe('the themes in use', () => {
  test('ride in the system prompt, not user messages, with or without a dashboard open', async () => {
    const { model, calls } = recordingModel([step({ text: 'Warmer it is.' })])
    const engine = await openTestEngine({ languageModel: async () => model })
    const earlier = { ...user('Hi'), metadata: {} }
    const answer = { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Hello.' }] }

    await converse(engine, {
      messages: [earlier, answer, user('A warmer accent, please')],
      themes: { appearance: 'dark', light: STOCK_THEME, dark: CLAY },
    })

    const [first, latest] = userTexts(calls[0]!.prompt)
    expect(first).not.toContain('<context>')
    expect(latest).toBe('A warmer accent, please')
    expect(calls[0]!.system).toContain('The app is drawn dark, in the theme "Clay": {"version":1')
    expect(calls[0]!.system).toContain('Its light theme is "Etlo"')
  })

  test('one theme picked for both appearances is written once', async () => {
    const { model, calls } = recordingModel([step({ text: 'Hi.' })])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Hi')], themes: IN_CLAY })

    expect(calls[0]!.system).toContain(
      'The app is drawn light, in the theme "Clay", its theme for both appearances',
    )
    expect(calls[0]!.system.split('"id":"clay"')).toHaveLength(2)
  })
})
