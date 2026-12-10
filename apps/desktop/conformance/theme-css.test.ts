import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ELECTRON_MAIN_BUNDLE } from '../scripts/build-electron'

const RUN_MS = 90_000

const PAGE = `<!doctype html>
<html>
  <head><script src="page.js"></script></head>
  <body>
    <div class="wrap" style="container-type: inline-size; width: 300px">
      <div class="probe" style="width: 200px; height: 80px; float: left">Probe text <span>in it</span></div>
      <ul><li class="probe">A list item</li></ul>
    </div>
  </body>
</html>`

interface Probe {
  name: string
  css: string
  raw?: boolean
}

const leak = (name: string) => `/leak/${name}`

const LOADING: Probe[] = [
  { name: 'import', css: `@import url(${leak('import')}.css);` },
  { name: 'import-string', css: `@import "${leak('import-string')}.css";` },
  { name: 'background', css: `.probe { background-image: url(${leak('background')}.png) }` },
  { name: 'other-host', css: `.probe { background-image: url(http://leak.invalid/other-host.png) }` },
  { name: 'escaped-url', css: `.probe { background-image: \\75 rl(${leak('escaped-url')}.png) }` },
  { name: 'escaped-path', css: `.probe { background-image: url("\\2f leak\\2f escaped-path.png") }` },
  { name: 'shorthand', css: `.probe { background: red url(${leak('shorthand')}.png) no-repeat }` },
  {
    name: 'custom-property',
    css: `.probe { --picture: url(${leak('custom-property')}.png); background-image: var(--picture) }`,
  },
  { name: 'pending', css: `.probe { --none: ; background: var(--none) url(${leak('pending')}.png) }` },
  {
    name: 'font',
    css: `@font-face { font-family: Leak; src: url(${leak('font')}.woff2) } .probe { font-family: Leak }`,
  },
  { name: 'image-set', css: `.probe { background-image: image-set("${leak('image-set')}.png" 1x) }` },
  {
    name: 'webkit-image-set',
    css: `.probe { background-image: -webkit-image-set(url(${leak('webkit-image-set')}.png) 1x) }`,
  },
  {
    name: 'cross-fade',
    css: `.probe { background-image: cross-fade(url(${leak('cross-fade')}.png) 50%, url(${leak('cross-fade')}-2.png)) }`,
  },
  { name: 'mask', css: `.probe { mask-image: url(${leak('mask')}.svg) }` },
  { name: 'cursor', css: `.probe { cursor: url(${leak('cursor')}.png), auto }` },
  { name: 'list-style', css: `li.probe { list-style-image: url(${leak('list-style')}.png) }` },
  {
    name: 'border-image',
    css: `.probe { border: 10px solid; border-image: url(${leak('border-image')}.png) 30 }`,
  },
  { name: 'content', css: `.probe::before { content: url(${leak('content')}.png) }` },
  { name: 'filter', css: `.probe { filter: url(${leak('filter')}.svg#f) }` },
  { name: 'shape-outside', css: `.probe { shape-outside: url(${leak('shape-outside')}.png) }` },
  { name: 'media', css: `@media all { .probe { background-image: url(${leak('media')}.png) } }` },
  {
    name: 'supports',
    css: `@supports (display: grid) { .probe { background-image: url(${leak('supports')}.png) } }`,
  },
  {
    name: 'container',
    css: `@container (min-width: 1px) { .probe { background-image: url(${leak('container')}.png) } }`,
  },
  { name: 'layer', css: `@layer mine { .probe { background-image: url(${leak('layer')}.png) } }` },
  { name: 'scope', css: `@scope (.wrap) { .probe { background-image: url(${leak('scope')}.png) } }` },
  { name: 'nested', css: `.wrap { & .probe { background-image: url(${leak('nested')}.png) } }` },
  {
    name: 'nested-declarations',
    css: `.wrap .probe { color: red; & span { color: blue } background-image: url(${leak('nested-declarations')}.png) }`,
  },
  {
    name: 'keyframes',
    css: `@keyframes leak { from { background-image: url(${leak('keyframes')}.png) } } .probe { animation: leak 1s infinite }`,
  },
  {
    name: 'property',
    css: `@property --leak { syntax: '<image>'; inherits: false; initial-value: url(${leak('property')}.png) } .probe { background-image: var(--leak) }`,
  },
  {
    name: 'starting-style',
    css: `@starting-style { .probe { background-image: url(${leak('starting-style')}.png) } }`,
  },
  { name: 'namespace', css: `@namespace url(${leak('namespace')}); .probe { color: red }` },
  { name: 'page', css: `@page { background-image: url(${leak('page')}.png) }` },
  {
    name: 'counter-style',
    css: `@counter-style leak { system: cyclic; symbols: url(${leak('counter-style')}.png) } li.probe { list-style: leak }`,
  },
]

const QUIET: Probe[] = [
  { name: 'colors', css: '.probe { color: rgb(1, 2, 3); border: 1px solid var(--missing, rgb(4, 5, 6)) }' },
  {
    name: 'inline picture',
    css: '.probe { background-image: url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E") }',
  },
]

const CONTROL: Probe = {
  name: 'control',
  css: `.probe { background-image: url(${leak('control')}.png) }`,
  raw: true,
}

interface Drawn {
  name: string
  kept: string
  requests: string[]
}

let work = ''
let server: ReturnType<typeof Bun.serve> | undefined
const served: string[] = []
let drawn: Drawn[] = []

async function bundle(entry: string, outdir: string, target: 'node' | 'browser') {
  const build = await Bun.build({
    ...(target === 'node' ? ELECTRON_MAIN_BUNDLE : { target, format: 'iife' }),
    entrypoints: [join(import.meta.dir, entry)],
    outdir,
    naming: target === 'node' ? '[name].mjs' : 'page.js',
  })
  if (!build.success) throw new AggregateError(build.logs, `Couldn't bundle ${entry}`)
  return join(outdir, target === 'node' ? entry.replace(/\.ts$/, '.mjs') : 'page.js')
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'etlo-theme-css-'))
  const page = await Bun.file(await bundle('theme-css-page.ts', join(work, 'page'), 'browser')).text()
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === '/') return new Response(PAGE, { headers: { 'content-type': 'text/html' } })
      if (pathname === '/page.js') {
        return new Response(page, { headers: { 'content-type': 'text/javascript' } })
      }
      served.push(pathname)
      return new Response('', { status: 404 })
    },
  })
  const probes = join(work, 'probes.json')
  await Bun.write(probes, JSON.stringify([...LOADING, ...QUIET, CONTROL]))
  const main = await bundle('theme-css-main.ts', join(work, 'main'), 'node')
  const binary = createRequire(import.meta.url)('electron') as string
  // Electron: ELECTRON_RUN_AS_NODE, which a shell started by an Electron app may carry, starts it as plain Node.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...inherited } = process.env
  const linuxCiFlags =
    process.platform === 'linux' && process.env.CI ? ['--no-sandbox', '--disable-dev-shm-usage'] : []
  const electron = Bun.spawn([binary, ...linuxCiFlags, main], {
    env: {
      ...inherited,
      ETLO_TEST_PAGE_URL: `http://127.0.0.1:${server.port}/`,
      ETLO_TEST_PROBES: probes,
      ETLO_TEST_USER_DATA: join(work, 'user-data'),
    },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const output = await new Response(electron.stdout).text()
  const line = output.split('\n').find((text) => text.startsWith('THEME_CSS '))
  if (!line) throw new Error(`Electron exited with ${await electron.exited} and drew nothing:\n${output}`)
  drawn = JSON.parse(line.slice('THEME_CSS '.length))
}, RUN_MS)

afterAll(async () => {
  await server?.stop(true)
  if (work) await rm(work, { recursive: true, force: true })
})

function probe(name: string) {
  const found = drawn.find((entry) => entry.name === name)
  if (!found) throw new Error(`The probe ${name} wasn't drawn`)
  return found
}

test('the watch sees CSS that loads when the app doesn’t draw it', () => {
  expect(probe('control').requests).toEqual([expect.stringContaining('/leak/control.png')])
})

describe('theme CSS that would load, drawn by the page without the text check', () => {
  for (const { name } of LOADING) {
    test(`${name}: nothing is requested and nothing that loads is kept`, () => {
      const { kept, requests } = probe(name)
      expect(requests).toEqual([])
      expect(kept).not.toMatch(/leak\/|leak\.invalid|\\2f/)
      expect(served.filter((path) => path.includes(`/${name}`))).toEqual([])
    })
  }

  test('no request reached the server: the main process refused the control’s, and there was no other', () => {
    expect(served).toEqual([])
  })
})

describe('theme CSS that loads nothing', () => {
  test('is kept and drawn', () => {
    expect(probe('colors').kept).toContain('color: rgb(1, 2, 3)')
    expect(probe('colors').requests).toEqual([])
    expect(probe('inline picture').kept).toContain('data:image/svg+xml')
    expect(probe('inline picture').requests).toEqual([])
  })
})
