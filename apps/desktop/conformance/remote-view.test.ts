import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ThemesState } from '../shared/theme-choices'
import { remoteLook } from '../electron/remote-theme'
import { ELECTRON_MAIN_BUNDLE } from '../scripts/build-electron'

const RUN_MS = 60_000

const PAGE = `<!doctype html>
<html>
  <head>
    <style>
      :root { --sidebar: #ffffff; --sidebar-foreground: #000000; --role-from-before: #123456 }
      .dark { --sidebar: #000000; --sidebar-foreground: #ffffff }
      body { background: var(--sidebar); color: var(--sidebar-foreground) }
    </style>
    <script>
      document.documentElement.style.setProperty('--sidebar', 'rgb(255, 0, 0)')
      setInterval(() => document.documentElement.classList.toggle('dark'), 50)
    </script>
  </head>
  <body>An engine's page</body>
</html>`

interface PageRead {
  sidebar: string
  darkClass: boolean
  colorScheme: string
  background: string
  text: string
  reach: Record<string, string>
}

let work = ''
let server: ReturnType<typeof Bun.serve> | undefined
let read: { light: PageRead; turnedDark: PageRead; reloaded: PageRead; preloads: number }

async function buildMain(outdir: string) {
  const build = await Bun.build({
    ...ELECTRON_MAIN_BUNDLE,
    entrypoints: [join(import.meta.dir, 'remote-view-main.ts')],
    outdir,
    naming: '[name].mjs',
  })
  if (!build.success) throw new AggregateError(build.logs, "Couldn't bundle the remote view's main")
  return join(outdir, 'remote-view-main.mjs')
}

function rgb(hex: string) {
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16))
  return `rgb(${r}, ${g}, ${b})`
}

function drawn(dark: boolean, role: string) {
  const state: ThemesState = {
    themes: [],
    unreadable: [],
    imageStamps: {},
    choices: { appearance: 'system', light: 'clay', dark: undefined, themeCss: true },
  }
  const match = new RegExp(`${role}: (#[0-9a-f]{6}) !important;`).exec(remoteLook(state, { dark }).css)
  if (!match) throw new Error(`Clay gives ${role} no hex color`)
  return match[1]!
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'etlo-remote-view-'))
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) =>
      new URL(request.url).pathname === '/api/version'
        ? Response.json({ version: '0.1.24', auth: 'session', setup: false })
        : new Response(PAGE, { headers: { 'content-type': 'text/html' } }),
  })
  const main = await buildMain(join(work, 'main'))
  const binary = createRequire(import.meta.url)('electron') as string
  // Electron: ELECTRON_RUN_AS_NODE, which a shell started by an Electron app may carry, starts it as plain Node.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...inherited } = process.env
  const linuxCiFlags =
    process.platform === 'linux' && process.env.CI ? ['--no-sandbox', '--disable-dev-shm-usage'] : []
  const electron = Bun.spawn([binary, ...linuxCiFlags, main], {
    env: {
      ...inherited,
      ETLO_TEST_ENGINE_URL: `http://127.0.0.1:${server.port}`,
      ETLO_TEST_USER_DATA: join(work, 'user-data'),
    },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const output = await new Response(electron.stdout).text()
  const line = output.split('\n').find((text) => text.startsWith('REMOTE_VIEW '))
  if (!line) throw new Error(`Electron exited with ${await electron.exited} and read nothing:\n${output}`)
  read = JSON.parse(line.slice('REMOTE_VIEW '.length))
}, RUN_MS)

afterAll(async () => {
  await server?.stop(true)
  if (work) await rm(work, { recursive: true, force: true })
})

test('the remote page has no preload, so neither the bridge nor anything that reaches the app’s IPC', () => {
  expect(read.preloads).toBe(0)
  for (const page of [read.light, read.turnedDark, read.reloaded]) {
    expect(page.reach).toEqual({
      etlo: 'undefined',
      require: 'undefined',
      process: 'undefined',
      ipcRenderer: 'undefined',
      electron: 'undefined',
      shellWorld: 'undefined',
    })
  }
})

test('the page is drawn in the person’s theme for the desktop app’s appearance, over its own', () => {
  expect(read.light).toMatchObject({
    sidebar: drawn(false, 'sidebar'),
    darkClass: false,
    colorScheme: 'light',
    background: rgb(drawn(false, 'sidebar')),
    text: rgb(drawn(false, 'sidebar-foreground')),
  })
})

test('the page follows the desktop app turning dark without a reload, and is drawn again after one', () => {
  const dark = {
    sidebar: drawn(true, 'sidebar'),
    darkClass: true,
    colorScheme: 'dark',
    background: rgb(drawn(true, 'sidebar')),
    text: rgb(drawn(true, 'sidebar-foreground')),
  }
  expect(read.turnedDark).toMatchObject(dark)
  expect(read.reloaded).toMatchObject(dark)
})
