import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, THEME_FILE_LIMIT, readThemeFile, themeFileText, type Theme } from './index'

const paper: Theme = {
  version: 1,
  workingOut: 1,
  id: 'paper',
  name: 'Paper',
  seeds: { accent: '#b4532a', contrast: 50 },
  light: { seeds: { background: '#fbf7f1' }, colors: { card: '#fffdf8' } },
}

function file(changes: Record<string, unknown> = {}) {
  return JSON.stringify({ kind: 'etlo-theme', version: 1, theme: paper, ...changes })
}

function problems(text: string) {
  const read = readThemeFile(text)
  return 'problems' in read ? read.problems.map((problem) => problem.message) : []
}

describe('an exported theme file', () => {
  test('reads back as the theme it was written from, a built-in theme’s shape included', () => {
    expect(readThemeFile(themeFileText(paper))).toEqual({ theme: paper, files: {} })
    for (const theme of BUILT_IN_THEMES) {
      expect(readThemeFile(themeFileText(theme))).toEqual({ theme, files: {} })
    }
  })

  test('says what it is and which version of the shape it is in, with the theme as its file holds it', () => {
    expect(JSON.parse(themeFileText(paper))).toEqual({ kind: 'etlo-theme', version: 1, theme: paper })
  })

  test('that is not JSON, or JSON that is no exported theme, says so', () => {
    expect(problems('{ "kind": ')).toEqual([expect.stringContaining('is not JSON')])
    for (const text of ['[]', '"paper"', '{}', JSON.stringify(paper), file({ kind: 'etlo-dashboard' })]) {
      expect(problems(text)).toEqual([expect.stringContaining('is not a theme exported from Etlo')])
    }
  })

  test('from a newer version of the shape is refused as that, and nothing else in it is read', () => {
    expect(problems(file({ version: 4, fonts: { light: 'AAAA' }, theme: 'later' }))).toEqual([
      'version: is 4, and this version of Etlo reads exported themes up to version 3. The file was exported from a newer version of Etlo: update Etlo to import it.',
    ])
    expect(problems(file({ version: 0 }))).toEqual([
      expect.stringContaining('version: must be a whole number'),
    ])
  })

  test('holding a theme from a newer version is refused by the theme’s own version', () => {
    expect(problems(file({ theme: { ...paper, version: 2 } }))).toEqual([
      expect.stringContaining('theme.version: is 2'),
    ])
  })

  test('holding no theme Etlo reads names the keys to fix', () => {
    expect(problems(file({ theme: { ...paper, id: '../../evil', seeds: undefined } }))).toEqual([
      expect.stringContaining('theme.id: must be a plain slug'),
      expect.stringContaining('theme.seeds: is missing'),
    ])
  })

  test('naming anything this version doesn’t hold, a path among them, is refused by name', () => {
    expect(problems(file({ files: { '../../.ssh/config': 'AAAA' }, path: '/etc' }))).toEqual([
      expect.stringContaining('path: is not a key'),
      expect.stringContaining("files.../../.ssh/config: is a file the theme doesn't name"),
    ])
  })

  test('over the size limit is refused before it is read, with the limit in the message', () => {
    const big = file({ theme: { ...paper, name: 'x'.repeat(THEME_FILE_LIMIT) } })
    expect(problems(big)).toEqual([
      'file: is larger than 23.4 MB, the most an exported theme holds. This is not a theme exported from Etlo.',
    ])
  })

  test('is measured in the bytes a file holds, not in characters', () => {
    const accented = file({ theme: { ...paper, name: 'é'.repeat(THEME_FILE_LIMIT / 2 - 100) } })
    expect(accented.length).toBeLessThan(THEME_FILE_LIMIT)
    expect(problems(accented)).toEqual([expect.stringContaining('larger than 23.4 MB')])
    const justUnder = file({ theme: { ...paper, name: 'é'.repeat(THEME_FILE_LIMIT / 2 - 200) } })
    expect(problems(justUnder)).toEqual([expect.stringContaining('theme.name: must be')])
  })
})

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 250, 251, 252])

const photographed: Theme = {
  ...paper,
  light: { ...paper.light!, backdrop: { image: 'backdrop-light.png', blur: 8, tint: 75 } },
}

describe('an exported theme with a backdrop', () => {
  test('holds the image it names, and reads back as the same theme and the same bytes', () => {
    const text = themeFileText(photographed, { 'backdrop-light.png': PNG, 'unrelated.png': PNG })
    expect(JSON.parse(text)).toMatchObject({
      version: 2,
      files: { 'backdrop-light.png': expect.any(String) },
    })
    expect(Object.keys(JSON.parse(text).files)).toEqual(['backdrop-light.png'])
    expect(readThemeFile(text)).toEqual({ theme: photographed, files: { 'backdrop-light.png': PNG } })
  })

  test('with a gradient is version 2, so an older Etlo says to update rather than drop it', () => {
    const gradient = {
      ...paper,
      light: {
        ...paper.light!,
        backdrop: {
          gradient: {
            angle: 90,
            stops: [
              { color: '#000000', at: 0 },
              { color: '#ffffff', at: 100 },
            ],
          },
          blur: 0,
          tint: 80,
        },
      },
    }
    expect(JSON.parse(themeFileText(gradient)).version).toBe(2)
    expect(JSON.parse(themeFileText(paper)).version).toBe(1)
  })

  test('missing the image it names, or holding one that is no JPEG, PNG or WebP by content, is refused', () => {
    const missing = file({ version: 2, theme: photographed })
    expect(problems(missing)).toEqual([expect.stringContaining('files.backdrop-light.png: is missing')])
    const svg = btoa('<svg xmlns="http://www.w3.org/2000/svg"/>')
    const notPng = file({ version: 2, theme: photographed, files: { 'backdrop-light.png': svg } })
    expect(problems(notPng)).toEqual([expect.stringContaining('is not a JPEG, PNG or WebP picture')])
    const notBase64 = file({ version: 2, theme: photographed, files: { 'backdrop-light.png': '%%' } })
    expect(problems(notBase64)).toEqual([expect.stringContaining('is not base64')])
  })
})

describe('an exported theme with CSS', () => {
  test('is version 3, so an older Etlo says to update rather than refuse the theme’s css key', () => {
    const styled: Theme = {
      ...paper,
      css: '[data-slot="sidebar"] { border-right: 2px solid var(--primary) }',
    }
    expect(JSON.parse(themeFileText(styled)).version).toBe(3)
    expect(readThemeFile(themeFileText(styled))).toEqual({ theme: styled, files: {} })
  })

  test('holding CSS that could load is refused under theme.css, naming what loads', () => {
    const loading = file({ version: 3, theme: { ...paper, css: '@import "https://x.test/a.css";' } })
    expect(problems(loading)).toEqual([expect.stringMatching(/^theme\.css: @import/)])
  })
})
