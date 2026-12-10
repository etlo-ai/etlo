import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUILT_IN_THEMES,
  COLOR_ROLES,
  THEME_FILE_LIMIT,
  resolveTheme,
  themeFileText,
  type Theme,
} from '@etlo/theme'
import { DEFAULT_CHOICES } from '../shared/theme-choices'
import { ThemeStore } from './theme-store'

let data: string
let store: ThemeStore

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), 'theme-store-'))
  store = new ThemeStore(data)
})

afterEach(() => {
  mock.restore()
  rmSync(data, { recursive: true, force: true })
})

function paper(id = 'paper', name = 'Paper'): Theme {
  return {
    version: 1,
    workingOut: 1,
    id,
    name,
    seeds: { accent: '#b4532a', contrast: 50 },
    light: { seeds: { background: '#fbf7f1' }, colors: { card: '#fffdf8' } },
  }
}

function writeByHand(folder: string, text: string) {
  mkdirSync(join(data, 'themes', folder), { recursive: true })
  writeFileSync(join(data, 'themes', folder, 'theme.json'), text)
}

test('nothing is kept before a person makes a theme or a choice', () => {
  expect(store.state()).toEqual({ themes: [], unreadable: [], choices: DEFAULT_CHOICES, imageStamps: {} })
})

test('a folder per theme is listed, by name', () => {
  writeByHand('paper', JSON.stringify(paper()))
  writeByHand('ink', JSON.stringify(paper('ink', 'Ink')))

  expect(store.state().themes).toEqual([paper('ink', 'Ink'), paper()])
})

test('a folder that holds no theme is listed under its name with what is wrong, and the others are unaffected', () => {
  writeByHand('paper', JSON.stringify(paper()))
  writeByHand('broken', '{ "version": 1, ')
  writeByHand('typo', JSON.stringify({ ...paper('typo'), sedes: {} }))
  mkdirSync(join(data, 'themes', 'empty'))

  const { themes, unreadable } = store.state()

  expect(themes).toEqual([paper()])
  expect(unreadable.map((theme) => theme.folder)).toEqual(['broken', 'empty', 'typo'])
  const [broken, empty, typo] = unreadable.map((theme) => theme.problems)
  expect(broken).toEqual([{ key: 'theme.json', message: expect.stringContaining('is not JSON') }])
  expect(empty).toEqual([{ key: 'theme.json', message: expect.stringContaining('is missing') }])
  expect(typo).toEqual([{ key: 'sedes', message: expect.stringContaining('sedes: is not a key') }])
})

test('a theme whose id is not its folder’s name is unreadable, and so is one under a built-in theme’s id', () => {
  writeByHand('copied', JSON.stringify(paper()))
  writeByHand('clay', JSON.stringify(paper('clay')))
  writeByHand('My Theme', JSON.stringify(paper()))

  const { themes, unreadable } = store.state()

  expect(themes).toEqual([])
  expect(unreadable).toEqual([
    { folder: 'clay', problems: [{ key: 'id', message: expect.stringContaining('built-in theme') }] },
    { folder: 'copied', problems: [{ key: 'id', message: expect.stringContaining('Write "copied"') }] },
    { folder: 'My Theme', problems: [{ key: 'folder', message: expect.stringContaining('my-theme') }] },
  ])
})

function kept() {
  return (readdirSync(data, { recursive: true }) as string[]).sort()
}

test('a saved theme is kept in a folder named by its id, and listed', () => {
  expect(store.save(paper())).toEqual(paper())

  expect(kept()).toEqual(['themes', 'themes/paper', 'themes/paper/theme.json'])
  expect(JSON.parse(readFileSync(join(data, 'themes/paper/theme.json'), 'utf8'))).toEqual(paper())
  expect(new ThemeStore(data).state().themes).toEqual([paper()])
})

test('saving a theme again under another name renames it in place', () => {
  store.save(paper())
  store.save(paper('paper', 'Warm paper'))

  expect(store.state().themes).toEqual([paper('paper', 'Warm paper')])
  expect(kept()).toEqual(['themes', 'themes/paper', 'themes/paper/theme.json'])
})

test('a save replaces an unreadable theme’s file', () => {
  writeByHand('paper', 'nope')
  store.save(paper())

  expect(store.state()).toMatchObject({ themes: [paper()], unreadable: [] })
})

test('what arrives is read as a theme before anything is written', () => {
  for (const sent of [
    undefined,
    'paper',
    [],
    {},
    { ...paper(), css: '@import "https://x.test/a.css";' },
    { ...paper(), shadow: 1 },
    { ...paper(), name: 7 },
  ]) {
    expect(() => store.save(sent)).toThrow('is not a theme Etlo can keep')
  }
  expect(() => store.save({ ...paper(), light: { seeds: { background: 'red' }, colors: {} } })).toThrow(
    'light.seeds.background: must be',
  )
  expect(kept()).toEqual([])
})

test('a save that names a path outside the themes folder, or an id that is no plain slug, is refused', () => {
  for (const id of ['../paper', '..', '/tmp/paper', 'a/b', 'a\\b', 'Paper', 'paper.', '', '.hidden', 7]) {
    expect(() => store.save({ ...paper(), id })).toThrow('id: must be a plain slug')
  }
  expect(kept()).toEqual([])
  expect(readdirSync(join(data, '..')).filter((name) => name === 'paper')).toEqual([])
})

test('a built-in theme can’t be saved over', () => {
  for (const { id } of BUILT_IN_THEMES) {
    expect(() => store.save(paper(id))).toThrow('is a built-in theme')
  }
  expect(kept()).toEqual([])
})

test('duplicating a built-in theme makes a theme of the person’s own', () => {
  const clay = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!

  expect(store.duplicate('clay')).toEqual({ ...clay, id: 'clay-copy', name: 'Clay copy' })
  expect(store.state().themes).toEqual([{ ...clay, id: 'clay-copy', name: 'Clay copy' }])
})

test('a copy takes an id and a name no folder has, an unreadable theme’s included', () => {
  store.save(paper())
  writeByHand('paper-copy-2', 'nope')

  expect(store.duplicate('paper')).toMatchObject({ id: 'paper-copy', name: 'Paper copy' })
  expect(store.duplicate('paper')).toMatchObject({ id: 'paper-copy-3', name: 'Paper copy 3' })
  expect(store.duplicate('paper-copy')).toMatchObject({ id: 'paper-copy-copy', name: 'Paper copy copy' })
})

test('a copy of a theme with the longest id and name still has an id and a name a theme can have', () => {
  const long = store.save(paper('p'.repeat(64), 'N'.repeat(80)))

  const copy = store.duplicate(long.id)

  expect(copy.id).toBe(`${'p'.repeat(59)}-copy`)
  expect(copy.name).toBe(`${'N'.repeat(75)} copy`)
  expect(store.state().themes.map((theme) => theme.id)).toEqual([copy.id, long.id])
})

test('only a theme the app has is duplicated', () => {
  writeByHand('broken', 'nope')

  for (const id of ['gone', 'broken', '../paper', undefined, 7]) {
    expect(() => store.duplicate(id)).toThrow('to duplicate')
  }
  expect(kept()).toEqual(['themes', 'themes/broken', 'themes/broken/theme.json'])
})

test('a theme of the person’s own is deleted with its folder, and so is an unreadable one', () => {
  store.save(paper())
  store.save(paper('ink', 'Ink'))
  writeByHand('My Theme', 'nope')

  store.delete('paper')
  store.delete('My Theme')

  expect(store.state()).toMatchObject({ themes: [paper('ink', 'Ink')], unreadable: [] })
  expect(kept()).toEqual(['themes', 'themes/ink', 'themes/ink/theme.json'])
})

test('a built-in theme can’t be deleted, and nothing outside the themes folder is', () => {
  store.save(paper())
  mkdirSync(join(data, 'workspace'))

  expect(() => store.delete('clay')).toThrow('is a built-in theme')
  for (const folder of ['../workspace', '..', '.', '', 'paper/..', 'paper/', '/', data, 'gone', undefined]) {
    expect(() => store.delete(folder)).toThrow('to delete')
  }
  expect(kept()).toEqual(['themes', 'themes/paper', 'themes/paper/theme.json', 'workspace'])
})

test('what is not a folder, and a hidden folder, is no theme', () => {
  mkdirSync(join(data, 'themes', '.git'), { recursive: true })
  writeFileSync(join(data, 'themes', '.DS_Store'), '')
  writeFileSync(join(data, 'themes', 'notes.txt'), 'mine')

  expect(store.state()).toEqual({ themes: [], unreadable: [], choices: DEFAULT_CHOICES, imageStamps: {} })
})

test('a theme’s folder is found by its name, and only a folder the store lists', () => {
  store.save(paper())
  writeByHand('My Theme', 'nope')

  expect(store.folderOf('paper')).toBe(join(data, 'themes', 'paper'))
  expect(store.folderOf('My Theme')).toBe(join(data, 'themes', 'My Theme'))
  expect(() => store.folderOf('clay')).toThrow('is a built-in theme')
  for (const folder of ['../paper', '..', '', 'gone', undefined]) {
    expect(() => store.folderOf(folder)).toThrow('There is no theme folder')
  }
})

test('a theme written before a color role existed reads, and the role takes its color from the seeds', () => {
  const file = readFileSync(join(import.meta.dir, 'fixtures/theme-before-code-roles.json'), 'utf8')
  writeByHand('harbor', file)
  const written = JSON.parse(file) as Theme
  const seedsOnly: Theme = {
    ...written,
    light: { ...written.light!, colors: {} },
    dark: { ...written.dark!, colors: {} },
  }

  const [harbor] = store.state().themes

  expect(harbor?.id).toBe('harbor')
  for (const appearance of ['light', 'dark'] as const) {
    const resolved = resolveTheme(harbor!, appearance).colors
    const fromSeeds = resolveTheme(seedsOnly, appearance).colors
    const absent = COLOR_ROLES.map((role) => role.name).filter(
      (name) => !(name in written[appearance]!.colors),
    )
    expect(absent).toContain('code-keyword')
    for (const name of absent) expect([name, resolved[name]]).toEqual([name, fromSeeds[name]])
    expect(resolved.foreground).toBe(written[appearance]!.colors.foreground!)
  }
})

const CHOICES = 'theme-choices.json'
const MIRROR = 'appearance.json'
const OLDEST_MIRROR = 'theme.json'

test('the choices, theme CSS switched off among them, are kept by the store, outside page storage, and read back', () => {
  const picked = { appearance: 'dark', light: 'clay', dark: 'paper', themeCss: false } as const

  expect(store.setChoices(picked)).toEqual(picked)

  expect(new ThemeStore(data).state().choices).toEqual(picked)
  expect(kept()).toEqual([CHOICES])
})

test('choices that arrive are read, and anything in them that is not a choice is the default', () => {
  expect(store.setChoices({ appearance: 'sepia', light: '../x', dark: 7 })).toEqual(DEFAULT_CHOICES)
  expect(store.setChoices('dark')).toEqual(DEFAULT_CHOICES)
  writeFileSync(join(data, CHOICES), 'nope')
  expect(store.state().choices).toEqual(DEFAULT_CHOICES)
})

test('a choice made before the store carries over from the main process’s mirror, once', () => {
  writeFileSync(join(data, MIRROR), JSON.stringify({ appearance: 'dark', light: 'clay' }))

  expect(store.state().choices).toEqual({
    appearance: 'dark',
    light: 'clay',
    dark: undefined,
    themeCss: true,
  })
  expect(kept()).toEqual([CHOICES])
  expect(new ThemeStore(data).state().choices).toEqual({
    appearance: 'dark',
    light: 'clay',
    dark: undefined,
    themeCss: true,
  })
})

test('a choice from before appearances were named carries over too', () => {
  writeFileSync(join(data, OLDEST_MIRROR), JSON.stringify({ theme: 'light' }))

  expect(store.state().choices).toEqual({ ...DEFAULT_CHOICES, appearance: 'light' })
  expect(kept()).toEqual([CHOICES])
})

test('choices the store already keeps win over an old file, which goes', () => {
  store.setChoices({ appearance: 'light', light: undefined, dark: 'clay' })
  writeFileSync(join(data, MIRROR), JSON.stringify({ appearance: 'dark' }))
  writeFileSync(join(data, OLDEST_MIRROR), JSON.stringify({ theme: 'dark' }))

  expect(store.state().choices).toEqual({
    appearance: 'light',
    light: undefined,
    dark: 'clay',
    themeCss: true,
  })
  expect(kept()).toEqual([CHOICES])
})

// macOS: a watch goes live a moment after it returns and misses a change made before, so a hidden file, no
// theme, is touched until a touch is heard.
async function watching() {
  let heard = () => {}
  const stop = store.watch(() => heard())
  for (let touch = 0; ; touch++) {
    if (touch === 40) {
      stop()
      throw new Error('Watcher did not fire')
    }
    const live = new Promise<boolean>((resolve) => {
      heard = () => resolve(true)
    })
    writeFileSync(join(data, 'themes', '.live'), String(touch))
    // oxlint-disable-next-line etlo/no-sleep-in-tests -- being live has no event: a touch the watcher missed is made again
    if (await Promise.race([live, Bun.sleep(100).then(() => false)])) break
  }
  const next = () =>
    new Promise<void>((resolve) => {
      heard = resolve
    })
  return { next, stop }
}

test('a hand edit to a theme’s file is announced', async () => {
  store.save(paper())
  const watch = await watching()
  const edited = watch.next()

  writeByHand('paper', JSON.stringify(paper('paper', 'Edited by hand')))

  await edited
  watch.stop()
  expect(store.state().themes).toEqual([paper('paper', 'Edited by hand')])
})

test('a theme folder made by hand, before any theme was, is announced', async () => {
  const watch = await watching()
  const made = watch.next()

  writeByHand('ink', JSON.stringify(paper('ink', 'Ink')))

  await made
  watch.stop()
  expect(store.state().themes).toEqual([paper('ink', 'Ink')])
})

function harbor(): Theme {
  return {
    version: 1,
    workingOut: 1,
    id: 'harbor',
    name: 'Harbor',
    seeds: { accent: 'oklch(0.62 0.12 230)', contrast: 64 },
    fonts: { interface: 'Inter', code: 'JetBrains Mono' },
    radius: 4,
    light: { seeds: { background: '#f4f7f9' }, colors: { card: '#ffffff', 'chart-1': '#1f6f8b' } },
    dark: { seeds: { background: '#11181c', accent: '#6cc4e0' }, colors: { sidebar: '#0b1114' } },
  }
}

let downloads: string

beforeEach(() => {
  downloads = mkdtempSync(join(tmpdir(), 'theme-downloads-'))
})

afterEach(() => {
  rmSync(downloads, { recursive: true, force: true })
})

function picked(text: string | Buffer) {
  const path = join(downloads, 'harbor.etlotheme')
  writeFileSync(path, text)
  return path
}

test('export then import in another app’s data folder gives the same theme', () => {
  store.save(harbor())
  const otherData = mkdtempSync(join(tmpdir(), 'theme-store-other-'))
  const other = new ThemeStore(otherData)
  try {
    const exported = store.export('harbor')
    expect(exported.theme).toEqual(harbor())

    const offer = other.offerFile(picked(exported.text))
    expect(offer).toEqual({ file: exported.text, theme: harbor(), existing: undefined })
    expect(other.import(offer.file, 'keep-both')).toEqual(harbor())

    expect(other.state().themes).toEqual(store.state().themes)
    expect(readFileSync(join(other.folderOf('harbor'), 'theme.json'), 'utf8')).toBe(
      readFileSync(join(store.folderOf('harbor'), 'theme.json'), 'utf8'),
    )
  } finally {
    rmSync(otherData, { recursive: true, force: true })
  }
})

test('only a theme of the person’s own is exported', () => {
  writeByHand('broken', 'nope')

  expect(() => store.export('clay')).toThrow('is a built-in theme')
  for (const id of ['broken', 'gone', '../harbor', undefined]) {
    expect(() => store.export(id)).toThrow('There is no theme')
  }
})

test('a file that is no theme, or one this version can’t read, says what is wrong and adds nothing', () => {
  const file = themeFileText(harbor())
  const refusals: [string | Buffer, string][] = [
    ['{ "kind":', 'is not JSON'],
    [JSON.stringify(harbor()), 'is not a theme exported from Etlo'],
    [file.replace('"version": 1', '"version": 4'), 'exported from a newer version of Etlo: update Etlo'],
    [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), 'is not JSON'],
  ]
  for (const [text, message] of refusals) {
    expect(() => store.offerFile(picked(text))).toThrow("This file can't be imported.")
    expect(() => store.offerFile(picked(text))).toThrow(message)
    expect(() => store.import(text.toString(), 'keep-both')).toThrow(message)
  }
  expect(kept()).toEqual([])
})

test('a file over the size limit is refused before it is read', () => {
  const big = picked(Buffer.alloc(THEME_FILE_LIMIT + 1, ' '))

  expect(() => store.offerFile(big)).toThrow('larger than 23.4 MB')
  expect(() => store.import(' '.repeat(THEME_FILE_LIMIT + 1), 'keep-both')).toThrow('larger than 23.4 MB')
  expect(kept()).toEqual([])
})

test('a file whose theme names a path is refused, and nothing is written anywhere', () => {
  for (const id of ['../../evil', '/tmp/evil', 'a/b', '..']) {
    const text = themeFileText({ ...harbor(), id })
    expect(() => store.offerFile(picked(text))).toThrow('theme.id: must be a plain slug')
    expect(() => store.import(text, 'replace')).toThrow('theme.id: must be a plain slug')
  }
  const extra = JSON.stringify({ ...JSON.parse(themeFileText(harbor())), files: { '../../x': '' } })
  expect(() => store.import(extra, 'keep-both')).toThrow("files.../../x: is a file the theme doesn't name")
  expect(kept()).toEqual([])
  expect(readdirSync(join(data, '..')).filter((name) => name === 'evil')).toEqual([])
})

test('what a page sends back to import is read again, and only text is a file', () => {
  for (const sent of [undefined, 7, harbor(), { text: themeFileText(harbor()) }]) {
    expect(() => store.import(sent, 'keep-both')).toThrow('is not the text of an exported theme')
  }
  expect(kept()).toEqual([])
})

test('a theme with the id of one of the person’s own is offered as that, and replaced only when the person chooses', () => {
  store.save(harbor())
  const renamed = themeFileText({ ...harbor(), name: 'Harbor at night', radius: 10 })

  expect(store.offerFile(picked(renamed)).existing).toEqual({ name: 'Harbor', builtIn: false })

  expect(store.import(renamed, 'keep-both')).toMatchObject({
    id: 'harbor-copy',
    name: 'Harbor at night copy',
  })
  expect(store.import(renamed, 'anything else')).toMatchObject({ id: 'harbor-copy-2' })
  expect(store.state().themes.find((theme) => theme.id === 'harbor')).toEqual(harbor())

  expect(store.import(renamed, 'replace')).toEqual({ ...harbor(), name: 'Harbor at night', radius: 10 })
  expect(store.state().themes.map((theme) => theme.id)).toEqual(['harbor', 'harbor-copy', 'harbor-copy-2'])
})

test('a theme with the id of an unreadable folder is offered as that, under the folder’s name', () => {
  writeByHand('harbor', 'nope')

  expect(store.offerFile(picked(themeFileText(harbor()))).existing).toEqual({
    name: 'harbor',
    builtIn: false,
  })
  expect(store.import(themeFileText(harbor()), 'keep-both')).toMatchObject({ id: 'harbor-copy' })
  expect(store.state().unreadable.map((theme) => theme.folder)).toEqual(['harbor'])
})

test('a theme with a built-in theme’s id is never replaced, and keeping both makes it one of the person’s own', () => {
  const clay = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
  const text = themeFileText({ ...clay, radius: 12 })

  expect(store.offerFile(picked(text)).existing).toEqual({ name: clay.name, builtIn: true })
  expect(() => store.import(text, 'replace')).toThrow('is a built-in theme')
  expect(kept()).toEqual([])

  expect(store.import(text, 'keep-both')).toEqual({ ...clay, radius: 12, id: 'clay-copy', name: 'Clay copy' })
})

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3])
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 9, 9])

function photo(image = 'backdrop-light.jpg', id = 'paper'): Theme {
  const theme = paper(id)
  return { ...theme, light: { ...theme.light!, backdrop: { image, blur: 12, tint: 70 } } }
}

test('a backdrop image is taken by its content and kept in the theme’s folder', () => {
  expect(store.save(photo(), { 'backdrop-light.jpg': JPEG })).toEqual(photo())

  expect(kept()).toEqual([
    'themes',
    'themes/paper',
    'themes/paper/backdrop-light.jpg',
    'themes/paper/theme.json',
  ])
  expect(new Uint8Array(readFileSync(join(data, 'themes/paper/backdrop-light.jpg')))).toEqual(JPEG)
  expect(store.image('paper', 'light')).toBe(`data:image/jpeg;base64,${Buffer.from(JPEG).toString('base64')}`)
  expect(store.image('paper', 'dark')).toBeNull()
  expect(store.image('clay', 'light')).toBeNull()
})

test('an image that is no JPEG, PNG or WebP by its content, or whose name says another type, is refused unwritten', () => {
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')
  expect(() => store.save(photo('backdrop-light.png'), { 'backdrop-light.png': svg })).toThrow(
    'is not a JPEG, PNG or WebP picture',
  )
  expect(() => store.save(photo('backdrop-light.png'), { 'backdrop-light.png': JPEG })).toThrow(
    'holds a JPEG picture',
  )
  expect(() => store.save(photo(), { 'backdrop-light.jpg': 'not bytes' })).toThrow('as bytes')
  expect(kept()).toEqual([])
})

test('a file the theme doesn’t name, or one named as a path, is never written', () => {
  expect(() => store.save(photo(), { 'backdrop-light.jpg': JPEG, '../../evil.jpg': JPEG })).toThrow(
    "doesn't name",
  )
  expect(() => store.save(photo('../evil.jpg'), { '../evil.jpg': JPEG })).toThrow('light.backdrop.image')
  expect(kept()).toEqual([])
})

test('a theme naming an image it doesn’t have is not saved, and a hand-made one is listed as unreadable', () => {
  expect(() => store.save(photo())).toThrow('backdrop-light.jpg')
  writeByHand('paper', JSON.stringify(photo()))
  writeByHand('ink', JSON.stringify(photo('backdrop-light.png', 'ink')))
  writeFileSync(join(data, 'themes/ink/backdrop-light.png'), 'GIF89a, renamed')

  const { themes, unreadable } = store.state()

  expect(themes).toEqual([])
  expect(unreadable).toEqual([
    {
      folder: 'ink',
      problems: [{ key: 'light.backdrop.image', message: expect.stringContaining('is not a JPEG') }],
    },
    {
      folder: 'paper',
      problems: [{ key: 'light.backdrop.image', message: expect.stringContaining('is missing') }],
    },
  ])
})

test('a backdrop image replaced by a folder is listed as unreadable, and the themes are still listed', () => {
  writeByHand('paper', JSON.stringify(photo()))
  mkdirSync(join(data, 'themes/paper/backdrop-light.jpg'))

  expect(store.state().unreadable).toEqual([
    {
      folder: 'paper',
      problems: [{ key: 'light.backdrop.image', message: expect.stringContaining('backdrop-light.jpg') }],
    },
  ])
})

test('a backdrop image whose bytes are replaced under the same name changes what is kept', () => {
  store.save(photo(), { 'backdrop-light.jpg': JPEG })
  const before = store.state()
  const other = JPEG.map((byte, index) => (index === JPEG.length - 1 ? byte + 1 : byte))

  writeFileSync(join(data, 'themes/paper/backdrop-light.jpg'), other)
  const byHand = store.state()
  store.save(photo(), { 'backdrop-light.jpg': JPEG })

  expect(byHand).not.toEqual(before)
  expect(store.state()).not.toEqual(byHand)
})

test('saving again keeps an image already in the folder, and drops one the theme no longer names', () => {
  store.save(photo(), { 'backdrop-light.jpg': JPEG })
  expect(store.save({ ...photo(), name: 'Paper again' })).toMatchObject({ name: 'Paper again' })
  expect(kept()).toContain('themes/paper/backdrop-light.jpg')

  store.save(photo('backdrop-light.png'), { 'backdrop-light.png': PNG })
  expect(kept()).toContain('themes/paper/backdrop-light.png')
  expect(kept()).not.toContain('themes/paper/backdrop-light.jpg')

  writeFileSync(join(data, 'themes/paper/notes.png'), 'a file of the person’s own')
  store.save(paper())
  expect(kept()).toEqual(['themes', 'themes/paper', 'themes/paper/notes.png', 'themes/paper/theme.json'])
})

test('duplicating a theme with a backdrop image copies the image', () => {
  store.save(photo(), { 'backdrop-light.jpg': JPEG })

  expect(store.duplicate('paper')).toMatchObject({ id: 'paper-copy' })
  expect(store.image('paper-copy', 'light')).toBe(store.image('paper', 'light'))
})

test('an export holds the image, and importing it brings the backdrop along', () => {
  store.save(photo(), { 'backdrop-light.jpg': JPEG })
  const { text } = store.export('paper')
  const otherData = mkdtempSync(join(tmpdir(), 'theme-store-other-'))
  try {
    const other = new ThemeStore(otherData)
    expect(other.import(text, 'keep-both')).toEqual(photo())
    expect(other.image('paper', 'light')).toBe(store.image('paper', 'light'))
  } finally {
    rmSync(otherData, { recursive: true, force: true })
  }
})

test('importing over a theme with Replace drops the backdrop image the imported theme doesn’t carry', () => {
  store.save(photo(), { 'backdrop-light.jpg': JPEG })
  const plain = themeFileText({ ...paper(), name: 'Plain paper' })

  store.import(plain, 'replace')

  expect(kept()).toEqual(['themes', 'themes/paper', 'themes/paper/theme.json'])
  expect(store.image('paper', 'light')).toBeNull()
})

test('an Undo removes the theme its Keep added, while the folder is as the Keep left it, a hidden file aside', () => {
  store.save(paper('ink', 'Ink'))
  const { theme, receipt } = store.keep(paper())
  expect(theme).toEqual(paper())
  // macOS: Finder leaves this in a folder a person looked at.
  writeFileSync(join(data, 'themes/paper/.DS_Store'), '')

  expect(store.undoKeep(receipt)).toEqual({ stayed: undefined })

  expect(kept()).toEqual(['themes', 'themes/ink', 'themes/ink/theme.json'])
})

test('an Undo leaves a theme its Keep added that was edited since, and names it', () => {
  const { receipt } = store.keep(paper())
  const file = join(data, 'themes/paper/theme.json')
  const edited = readFileSync(file, 'utf8').replace('"Paper"', '"Paper, by hand"')
  writeFileSync(file, edited)

  expect(store.undoKeep(receipt)).toEqual({ stayed: 'Paper, by hand' })

  expect(readFileSync(file, 'utf8')).toBe(edited)
})

test('an Undo leaves a theme its Keep added once the person put a file of their own in its folder', () => {
  const { receipt } = store.keep(paper())
  writeFileSync(join(data, 'themes/paper/notes.txt'), 'where the orange came from')

  expect(store.undoKeep(receipt)).toEqual({ stayed: 'Paper' })

  expect(kept()).toEqual(['themes', 'themes/paper', 'themes/paper/notes.txt', 'themes/paper/theme.json'])
})

test('an Undo saves back the theme its Keep saved over, with the picture the Keep dropped and the person’s files', () => {
  store.save(photo(), { 'backdrop-light.jpg': JPEG })
  writeFileSync(join(data, 'themes/paper/notes.txt'), 'mine')
  const { receipt } = store.keep({ ...paper(), name: 'Plain paper' })
  expect(kept()).toEqual(['themes', 'themes/paper', 'themes/paper/notes.txt', 'themes/paper/theme.json'])

  expect(store.undoKeep(receipt)).toEqual({ stayed: undefined })

  expect(store.state().themes).toEqual([photo()])
  expect(new Uint8Array(readFileSync(join(data, 'themes/paper/backdrop-light.jpg')))).toEqual(JPEG)
  expect(readFileSync(join(data, 'themes/paper/notes.txt'), 'utf8')).toBe('mine')
})

test('an Undo leaves a theme its Keep saved over that the person edited since', () => {
  store.save(paper())
  const { receipt } = store.keep({ ...paper(), name: 'Warm paper' })
  const edited = store.save({ ...paper(), name: 'Warm paper, mine' })

  expect(store.undoKeep(receipt)).toEqual({ stayed: 'Warm paper, mine' })

  expect(store.state().themes).toEqual([edited])
})

test('an Undo of a Keep whose theme the person deleted since brings nothing back', () => {
  store.save(paper())
  const { receipt } = store.keep({ ...paper(), name: 'Warm paper' })
  store.delete('paper')

  expect(store.undoKeep(receipt)).toEqual({ stayed: undefined })

  expect(kept()).toEqual(['themes'])
})

test('a Keep is refused over a folder that holds no theme Etlo reads, which an Undo couldn’t bring back', () => {
  writeByHand('paper', 'nope')

  expect(() => store.keep(paper())).toThrow('Nothing was kept')

  expect(readFileSync(join(data, 'themes/paper/theme.json'), 'utf8')).toBe('nope')
})

test('only a Keep the store made is undone, once: a page can’t name a theme to undo', () => {
  store.save(paper())
  const { receipt } = store.keep(paper('ink', 'Ink'))

  expect(() => store.undoKeep('clay')).toThrow('no Keep to undo')
  for (const forged of ['paper', 'ink', '../paper', join(data, 'themes/paper'), '', undefined, { receipt }]) {
    expect(() => store.undoKeep(forged)).toThrow('no Keep to undo')
  }
  expect(store.state().themes).toEqual([paper('ink', 'Ink'), paper()])

  store.undoKeep(receipt)
  expect(() => store.undoKeep(receipt)).toThrow('no Keep to undo')
  expect(store.state().themes).toEqual([paper()])
})

function overtakenBy(write: () => void) {
  return new ThemeStore(data, write)
}

test('a file another program adds to the theme’s folder once an Undo has checked it is kept', () => {
  const overtaken = overtakenBy(() => {
    mkdirSync(join(data, 'themes/paper'), { recursive: true })
    writeFileSync(join(data, 'themes/paper/notes.txt'), 'written while Undo ran')
  })
  const { receipt } = overtaken.keep(paper())

  overtaken.undoKeep(receipt)

  expect(readFileSync(join(data, 'themes/paper/notes.txt'), 'utf8')).toBe('written while Undo ran')
})

test('an edit another program saves once an Undo has checked the folder is not saved over, and Undo says so', () => {
  const edited = JSON.stringify({ ...paper(), name: 'Warm paper, mine' })
  const overtaken = overtakenBy(() => writeByHand('paper', edited))
  overtaken.save(paper())
  writeFileSync(join(data, 'themes/paper/notes.txt'), 'mine')
  const { receipt } = overtaken.keep({ ...paper(), name: 'Warm paper' })

  expect(() => overtaken.undoKeep(receipt)).toThrow("couldn't move it back")

  expect(readFileSync(join(data, 'themes/paper/theme.json'), 'utf8')).toBe(edited)
  expect(readFileSync(join(data, 'themes/.undo-paper/notes.txt'), 'utf8')).toBe('mine')
  expect(store.state().themes).toMatchObject([{ id: 'paper', name: 'Warm paper, mine' }])
})

test('a theme folder an Undo had set aside when the app stopped is not listed, and is put back at the next start', () => {
  store.save(paper())
  store.save(paper('ink', 'Ink'))
  renameSync(join(data, 'themes/paper'), join(data, 'themes/.undo-paper'))
  expect(store.state().themes).toEqual([paper('ink', 'Ink')])

  const restarted = new ThemeStore(data)

  expect(restarted.state()).toMatchObject({ themes: [paper('ink', 'Ink'), paper()], unreadable: [] })
  expect(kept()).toEqual([
    'themes',
    'themes/ink',
    'themes/ink/theme.json',
    'themes/paper',
    'themes/paper/theme.json',
  ])
})

test('a folder set aside whose theme’s name was taken since stays where it is, unlisted, nothing is lost, and the log says so', () => {
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  store.save({ ...paper(), name: 'Set aside' })
  renameSync(join(data, 'themes/paper'), join(data, 'themes/.undo-paper'))
  store.save(paper())

  const restarted = new ThemeStore(data)

  expect(restarted.state()).toMatchObject({ themes: [paper()], unreadable: [] })
  expect(readFileSync(join(data, 'themes/.undo-paper/theme.json'), 'utf8')).toContain('Set aside')
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('something else is named "paper"'))
})

function linkedElsewhere(files: Record<string, string | Uint8Array>) {
  const elsewhere = join(data, 'elsewhere')
  mkdirSync(elsewhere)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(elsewhere, name), content)
  mkdirSync(join(data, 'themes'), { recursive: true })
  symlinkSync(elsewhere, join(data, 'themes/paper'))
  return elsewhere
}

test('a theme folder that is a link is not saved, kept or deleted through, and what it leads to is untouched', () => {
  const elsewhere = linkedElsewhere({ 'theme.json': 'theirs', 'backdrop-light.jpg': JPEG })

  expect(() => store.save(paper())).toThrow('is a link')
  expect(() => store.keep(paper())).toThrow('is a link')
  expect(() => store.import(themeFileText(paper()), 'replace')).toThrow('is a link')
  expect(() => store.delete('paper')).toThrow('is a link')

  expect(readdirSync(elsewhere).sort()).toEqual(['backdrop-light.jpg', 'theme.json'])
  expect(readFileSync(join(elsewhere, 'theme.json'), 'utf8')).toBe('theirs')
  expect(lstatSync(join(data, 'themes/paper')).isSymbolicLink()).toBe(true)
})

test('an Undo is refused once its theme’s folder was replaced by a link, and what the link leads to is untouched', () => {
  store.save(paper())
  const { receipt } = store.keep({ ...paper(), name: 'Warm paper' })
  const elsewhere = join(data, 'elsewhere')
  renameSync(join(data, 'themes/paper'), elsewhere)
  symlinkSync(elsewhere, join(data, 'themes/paper'))
  const left = readFileSync(join(elsewhere, 'theme.json'), 'utf8')

  expect(() => store.undoKeep(receipt)).toThrow('is a link')

  expect(readFileSync(join(elsewhere, 'theme.json'), 'utf8')).toBe(left)
  expect(left).toContain('Warm paper')
})
