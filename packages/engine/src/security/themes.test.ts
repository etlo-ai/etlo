import { afterEach, describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BUILT_IN_THEMES, THEME_CSS_LIMIT } from '@etlo/theme'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createUIMessageStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { AgentUIMessage } from '../agent/agent.ts'
import type { AgentRuntime } from '../agent/agent-turn.ts'
import { converse, toolOutput, user } from '../agent/agent-fixtures.ts'
import { THEME_OFFER_LIMIT, type ThemesInUse } from '../agent/theme-tools.ts'
import type { Engine } from '../engine.ts'
import { cleanup, openTestEngine, owner, serveTestEngine, workspaceOf } from '../testing/harness.ts'
import { step } from './fixtures.ts'

afterEach(cleanup)

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
const IN_CLAY: ThemesInUse = { appearance: 'light', light: CLAY, dark: CLAY }
const THEME_TOOLS = ['theme_reference', 'propose_theme']

function recordingModel(script: ReturnType<typeof step>[]) {
  const calls: { tools: string[]; prompt: unknown }[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      calls.push({ tools: (options.tools ?? []).map((offered) => offered.name), prompt: options.prompt })
      return script[calls.length - 1]!
    },
  })
  return { model, calls }
}

async function workspaceFiles(engine: Engine) {
  const root = workspaceOf(engine).root
  const paths = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(
      (path) =>
        !/\.(duckdb|sqlite)(-wal|-shm)?$/.test(path) &&
        !path.includes(join(root, 'logs')) &&
        path !== join(root, '.git', 'index'),
    )
    .sort()
  return Promise.all(paths.map(async (path) => [path, await readFile(path, 'utf8')] as const))
}

function tokenHoldingRuntime() {
  const minted = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  const runtime: AgentRuntime = {
    answer: async (turn) =>
      createUIMessageStream<AgentUIMessage>({
        originalMessages: turn.messages,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageMetadata: turn.metadata })
          minted.resolve(turn.grantTools((chunk) => writer.write(chunk)).token)
          await release.promise
          writer.write({ type: 'finish' })
        },
        onEnd: ({ messages }) => turn.end(messages),
      }),
  }
  return { runtime, token: minted.promise, release: release.resolve }
}

describe("a client that can't keep themes", () => {
  test('is offered no theme tool on an API key', async () => {
    const { model, calls } = recordingModel([step({ text: 'Hi.' })])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Make it look like Dracula')] })

    for (const name of THEME_TOOLS) expect(calls[0]!.tools).not.toContain(name)
  })

  test('gets no proposal for a theme with CSS: the call is refused as a tool it was never offered', async () => {
    const neon = { ...CLAY, id: 'neon', name: 'Neon', css: '[data-slot="sidebar-footer"] { display: none }' }
    const { model, calls } = recordingModel([
      step({ tool: 'propose_theme', input: { theme: neon } }),
      step({ text: 'No theme, then.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Hide the account menu')] })

    expect(calls[1]!.tools).not.toContain('propose_theme')
    expect(JSON.stringify(calls[1]!.prompt)).not.toContain('"proposed"')
    expect(JSON.stringify(calls[1]!.prompt)).toContain("unavailable tool 'propose_theme'")
  })

  test("is offered no theme tool in the dashboard editor, and the agent isn't told about themes", async () => {
    const { model, calls } = recordingModel([step({ text: 'Hi.' })])
    const engine = await openTestEngine({ languageModel: async () => model, blank: false })

    await converse(engine, {
      dashboardId: 'sales',
      editor: {},
      messages: [user('Make it look like Dracula')],
    })

    for (const name of THEME_TOOLS) expect(calls[0]!.tools).not.toContain(name)
    const system = (calls[0]!.prompt as { role: string; content: unknown }[])[0]!
    expect(String(system.content)).not.toContain('Themes:')
  })

  test('gets a turn token that neither lists nor runs the theme tools; one that keeps themes gets both', async () => {
    const tokenTools = async (themes: ThemesInUse | undefined) => {
      const held = tokenHoldingRuntime()
      const engine = await openTestEngine({ agentRuntime: async () => held.runtime })
      const server = serveTestEngine(engine)
      const turn = await engine.streamAgentTurn(owner, { messages: [user('Probe the tools')], themes })
      const read = Array.fromAsync(turn.stream)
      const headers = { authorization: `Bearer ${await held.token}` }
      const client = new Client({ name: 'probe', version: '1.0.0' })
      const url = new URL(`http://127.0.0.1:${server.port}/_mcp/turn`)
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
      const names = (await client.listTools()).tools.map((tool) => tool.name)
      const called = await client.callTool({ name: 'theme_reference', arguments: {} })
      await client.close()
      held.release()
      await read
      await turn.ended
      return { names, called }
    }

    const without = await tokenTools(undefined)
    const kept = await tokenTools(IN_CLAY)

    for (const name of THEME_TOOLS) expect(without.names).not.toContain(name)
    expect(without.called.isError).toBe(true)
    expect(JSON.stringify(without.called.content)).toContain("unavailable tool 'theme_reference'")
    for (const name of THEME_TOOLS) expect(kept.names).toContain(name)
    expect(kept.called.isError).toBeFalsy()
  })

  test('a chat request whose themes are not themes is refused before the turn starts', async () => {
    const { model, calls } = recordingModel([step({ text: 'Hi.' })])
    const engine = await openTestEngine({ languageModel: async () => model })
    const server = serveTestEngine(engine)

    const response = await fetch(`http://127.0.0.1:${server.port}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({
        messages: [user('Hi')],
        themes: {
          appearance: 'light',
          light: { ...CLAY, css: '@import "https://x.test/a.css";' },
          dark: CLAY,
        },
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.text()).toContain('css: @import')
    expect(calls).toHaveLength(0)
  })
})

describe('a theme proposal', () => {
  test('over the size limit is refused without being read', async () => {
    const oversized = {
      ...CLAY,
      name: 'Big',
      light: { seeds: { background: '#ffffff' }, colors: { padding: 'x'.repeat(THEME_OFFER_LIMIT) } },
    }
    const { model, calls } = recordingModel([
      step({ tool: 'propose_theme', input: { theme: oversized } }),
      step({ text: 'Too big.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Make it look like Dracula')], themes: IN_CLAY })

    const answer = toolOutput(calls[1]!.prompt, 'propose_theme').value as {
      proposed: boolean
      problems: { key: string; message: string }[]
    }
    expect(answer.proposed).toBe(false)
    expect(answer.problems).toHaveLength(1)
    expect(answer.problems[0]!.message).toContain(`over the ${THEME_OFFER_LIMIT} a theme may hold`)
  })

  test('with theme CSS that could load is refused by its key, naming the part that loads', async () => {
    const neon = { ...CLAY, id: 'neon', name: 'Neon' }
    const loading = [
      'a { background: url(https://x.test/a.png) }',
      '@import "https://x.test/a.css";',
      '[data-slot="sidebar"] { background: image-set("https://x.test/a.png" 1x) }',
      '@font-face { font-family: X; src: url(//x.test/x.woff2) }',
      'a { background: \\75 rl(https://x.test/a.png) }',
    ]
    const { model, calls } = recordingModel([
      ...loading.map((css) => step({ tool: 'propose_theme', input: { theme: { ...neon, css } } })),
      step({ text: 'No loading, then.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Put a picture from the web on the sidebar')], themes: IN_CLAY })

    const named = ['url(https://x.test/a.png)', '@import', 'image-set(', 'url(//x.test/x.woff2)', 'url(']
    for (const [index, part] of named.entries()) {
      const answer = toolOutput(calls[index + 1]!.prompt, 'propose_theme').value as {
        proposed: boolean
        problems: { key: string; message: string }[]
      }
      expect(answer.proposed).toBe(false)
      expect(answer.problems.map((problem) => problem.key)).toEqual(['css'])
      expect(answer.problems[0]!.message).toContain(part)
    }
  })

  test('with theme CSS over the size limit is refused by its key, saying the limit', async () => {
    const css = `[data-slot="widget"] { border-radius: 0 }${' '.repeat(THEME_CSS_LIMIT)}`
    const { model, calls } = recordingModel([
      step({ tool: 'propose_theme', input: { theme: { ...CLAY, id: 'neon', name: 'Neon', css } } }),
      step({ text: 'Too long.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Square the widgets')], themes: IN_CLAY })

    const answer = toolOutput(calls[1]!.prompt, 'propose_theme').value as {
      proposed: boolean
      problems: { key: string; message: string }[]
    }
    expect(answer.proposed).toBe(false)
    expect(answer.problems.map((problem) => problem.key)).toEqual(['css'])
    expect(answer.problems[0]!.message).toContain(`${THEME_CSS_LIMIT / 1024} KB`)
  })

  test('with theme CSS that loads nothing is proposed with its CSS, under the CSS limit rather than the theme’s', async () => {
    const rules = Array.from({ length: 600 }, (_, index) => `[data-series="${index}"] { opacity: 0.9 }`)
    const css = `[data-slot="widget-title"] { text-transform: uppercase }\n${rules.join('\n')}`
    expect(css.length).toBeGreaterThan(THEME_OFFER_LIMIT)
    const { model, calls } = recordingModel([
      step({ tool: 'propose_theme', input: { theme: { ...CLAY, id: 'neon', name: 'Neon', css } } }),
      step({ text: 'Here it is.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Set the widget titles in capitals')], themes: IN_CLAY })

    const answer = toolOutput(calls[1]!.prompt, 'propose_theme').value
    expect(answer).toMatchObject({ proposed: true, theme: { id: 'neon', css } })
  })

  test('with a backdrop image is refused by its key; a gradient backdrop is proposed', async () => {
    const photo = {
      ...CLAY,
      id: 'photo',
      name: 'Photo',
      dark: { ...CLAY.dark!, backdrop: { image: 'backdrop-dark.jpg', blur: 10, tint: 70 } },
    }
    const gradient = {
      ...CLAY,
      id: 'dusk',
      name: 'Dusk',
      dark: {
        ...CLAY.dark!,
        backdrop: {
          gradient: {
            angle: 160,
            stops: [
              { color: '#1d3557', at: 0 },
              { color: '#e07a5f', at: 100 },
            ],
          },
          blur: 0,
          tint: 75,
        },
      },
    }
    const { model, calls } = recordingModel([
      step({ tool: 'propose_theme', input: { theme: photo } }),
      step({ tool: 'propose_theme', input: { theme: gradient } }),
      step({ text: 'A gradient, then.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Put my holiday photo behind the app')], themes: IN_CLAY })

    const refused = toolOutput(calls[1]!.prompt, 'propose_theme').value as {
      proposed: boolean
      problems: { key: string; message: string }[]
    }
    expect(refused.proposed).toBe(false)
    expect(refused.problems.map((problem) => problem.key)).toEqual(['dark.backdrop.image'])
    expect(refused.problems[0]!.message).toContain('comes only from the user')
    const proposed = toolOutput(calls[2]!.prompt, 'propose_theme').value as {
      proposed: boolean
      theme: unknown
    }
    expect(proposed).toMatchObject({ proposed: true, theme: { dark: { backdrop: gradient.dark.backdrop } } })
  })

  test('with a scene that could load is refused by its key; one that loads nothing is proposed, under the scene limit rather than the theme’s', async () => {
    const scene = (inside: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inside}</svg>`
    const withScene = (svg: string) => ({
      ...CLAY,
      id: 'drawn',
      name: 'Drawn',
      dark: { ...CLAY.dark!, backdrop: { scene: svg, blur: 0, tint: 80 } },
    })
    const loading = [
      scene('<image href="https://x.test/a.png"/>'),
      scene('<style>@import "https://x.test/a.css";</style>'),
      scene('<rect style="fill:url(//x.test/p.svg#g)"/>'),
      scene('<rect style="fill:&#117;rl(//x.test/p.svg#g)"/>'),
    ]
    const shapes = Array.from(
      { length: 900 },
      (_, index) => `<circle cx="${index}" cy="5" r="2" fill="url(#ink)"/>`,
    )
    const quiet = scene(`<defs><linearGradient id="ink"/></defs>${shapes.join('')}`)
    expect(quiet.length).toBeGreaterThan(THEME_OFFER_LIMIT)
    const { model, calls } = recordingModel([
      ...loading.map((svg) => step({ tool: 'propose_theme', input: { theme: withScene(svg) } })),
      step({ tool: 'propose_theme', input: { theme: withScene(quiet) } }),
      step({ text: 'Here it is.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Draw something behind the app')], themes: IN_CLAY })

    for (const index of loading.keys()) {
      const answer = toolOutput(calls[index + 1]!.prompt, 'propose_theme').value as {
        proposed: boolean
        problems: { key: string; message: string }[]
      }
      expect(answer.proposed).toBe(false)
      expect(answer.problems.map((problem) => problem.key)).toEqual(['dark.backdrop.scene'])
      expect(answer.problems[0]!.message).toContain('loads nothing')
    }
    const proposed = toolOutput(calls[loading.length + 1]!.prompt, 'propose_theme').value
    expect(proposed).toMatchObject({ proposed: true, theme: { dark: { backdrop: { scene: quiet } } } })
  })

  test('with a scene that could run something, or move where reduced motion can’t stop it, is refused by its key', async () => {
    const scene = (inside: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inside}</svg>`
    const withScene = (svg: string) => ({
      ...CLAY,
      id: 'drawn',
      name: 'Drawn',
      dark: { ...CLAY.dark!, backdrop: { scene: svg, blur: 0, tint: 80 } },
    })
    const refused = [
      [scene('<script>alert(1)</script>'), '<script>'],
      [scene('<rect onclick="alert(1)"/>'), 'onclick='],
      [scene('<foreignObject><p>hi</p></foreignObject>'), '<foreignObject>'],
      [scene('<rect><animate attributeName="x" to="4" dur="1s"/></rect>'), '<animate>'],
      [
        scene('<style>@keyframes a{to{opacity:0}}rect{animation:a 1s}</style><rect/>'),
        'prefers-reduced-motion',
      ],
    ] as const
    const { model, calls } = recordingModel([
      ...refused.map(([svg]) => step({ tool: 'propose_theme', input: { theme: withScene(svg) } })),
      step({ text: 'Here it is.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Draw something moving behind the app')], themes: IN_CLAY })

    for (const [index, [, says]] of refused.entries()) {
      const answer = toolOutput(calls[index + 1]!.prompt, 'propose_theme').value as {
        proposed: boolean
        problems: { key: string; message: string }[]
      }
      expect(answer.proposed).toBe(false)
      expect(answer.problems.map((problem) => problem.key)).toEqual(['dark.backdrop.scene'])
      expect(answer.problems[0]!.message).toContain(says)
    }
  })

  test('is told a scene in use by its size, never shown its markup', async () => {
    const halftone = BUILT_IN_THEMES.find((theme) => theme.id === 'halftone')!
    const { model, calls } = recordingModel([step({ text: 'A halftone sunrise.' })])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, {
      messages: [user('What theme am I using?')],
      themes: { appearance: 'dark', light: halftone, dark: halftone },
    })

    const prompt = JSON.stringify(calls[0]!.prompt)
    expect(prompt).toContain('Halftone')
    expect(prompt).toContain('an SVG scene of')
    expect(prompt).not.toContain('<svg')
    expect(prompt.length).toBeLessThan(halftone.dark!.backdrop!.scene!.length)
  })

  test('allows backdrop: null to remove a backdrop and { keep: true, blur, tint } to adjust it, while refusing image or invalid values under keep', async () => {
    const remove = { ...CLAY, id: 'plain', name: 'Plain', dark: { ...CLAY.dark!, backdrop: null } }
    const adjust = {
      ...CLAY,
      id: 'soft',
      name: 'Soft',
      dark: { ...CLAY.dark!, backdrop: { keep: true, blur: 10, tint: 85 } },
    }
    const smuggled = {
      ...CLAY,
      id: 'bad1',
      name: 'Bad1',
      dark: { ...CLAY.dark!, backdrop: { keep: true, image: 'evil.jpg', blur: 8 } },
    }
    const lowTint = {
      ...CLAY,
      id: 'bad2',
      name: 'Bad2',
      dark: { ...CLAY.dark!, backdrop: { keep: true, tint: 10 } },
    }
    const { model, calls } = recordingModel([
      step({ tool: 'propose_theme', input: { theme: remove } }),
      step({ tool: 'propose_theme', input: { theme: adjust } }),
      step({ tool: 'propose_theme', input: { theme: smuggled } }),
      step({ tool: 'propose_theme', input: { theme: lowTint } }),
      step({ text: 'Done.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Adjust the backdrop')], themes: IN_CLAY })

    expect(toolOutput(calls[1]!.prompt, 'propose_theme').value).toMatchObject({
      proposed: true,
      backdropChanges: { dark: { kind: 'remove' } },
    })
    expect(toolOutput(calls[2]!.prompt, 'propose_theme').value).toMatchObject({
      proposed: true,
      backdropChanges: { dark: { kind: 'adjust', blur: 10, tint: 85 } },
    })
    expect(toolOutput(calls[3]!.prompt, 'propose_theme').value).toMatchObject({
      proposed: false,
      problems: [{ key: 'dark.backdrop.image' }],
    })
    expect(toolOutput(calls[4]!.prompt, 'propose_theme').value).toMatchObject({
      proposed: false,
      problems: [{ key: 'dark.backdrop.tint' }],
    })
  })

  test('writes nothing to the workspace and makes no commit', async () => {
    const theme = { ...CLAY, id: 'dracula', name: 'Dracula' }
    const { model } = recordingModel([
      step({ tool: 'theme_reference', input: {} }),
      step({ tool: 'propose_theme', input: { theme } }),
      step({ text: 'Here it is.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })
    const before = await workspaceFiles(engine)
    const head = (await engine.historyEntries(owner))[0]

    await converse(engine, { messages: [user('Make it look like Dracula')], themes: IN_CLAY })

    expect(await workspaceFiles(engine)).toEqual(before)
    expect((await engine.historyEntries(owner))[0]).toEqual(head)
  })
})
