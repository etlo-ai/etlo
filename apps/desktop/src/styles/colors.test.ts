import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { COLOR_ROLES } from '@etlo/theme'

const SOURCE = new URL('../', import.meta.url)

function sourceFiles() {
  const files = [...new Bun.Glob('**/*.{ts,tsx,css}').scanSync(SOURCE.pathname)]
  return files.filter((file) => !/\.test\.tsx?$/.test(file)).sort()
}

const LEFT_ON_PURPOSE: Record<string, string> = {
  'components/logo.tsx': 'the app icon: its violet gradient and white letter are the brand',
  'components/provider-logo.tsx':
    'third-party AI brand marks (Claude orange, Antigravity gradient) keep their brand colors',
  'components/agent-icon.tsx': 'the agent’s white eye and dark pupil, which are its face in every theme',
  'components/icons/new-chat-icon.tsx': 'the agent’s eye in the New chat icon, as in agent-icon.tsx',
  'features/connectors/build-connector-art.tsx': 'the agent’s eye and its yellow hat, artwork',
  'components/connector-logo.tsx':
    'the Website connector’s flat Earth logo, Strata’s translucent tonal bands, and the translucent inset ring over colored logos',
  'features/dashboard-editor/canvas/agent-change-tag.tsx':
    'the agent’s tag over a change it made, in the app icon’s gradient with white on it, as the agent’s mark',
  'features/dashboard/widgets/palettes.ts':
    'the five named palettes keep their colors (ticket 04 adjusts them to a card)',
  'features/dashboard/widgets/chart-series.ts': 'series past the fifth, from --chart-extra-l (ticket 04)',
  'components/code-editor.tsx': 'the completion tooltip’s rgb() shadow, written in the editor’s theme object',
  'components/color-field.tsx': 'the color picker’s tracks, which draw the colors they pick from',
  'features/shell/sidebar-colors.ts':
    'the nine curated folder tint presets, clamped in OKLCH to stay readable on any theme',
}

const LINES_LEFT_ON_PURPOSE: [RegExp, string][] = [
  [/shadow-\[[^\]]*\]/g, 'a shadow, which theme CSS reaches'],
  [/--frame-gradient: linear-gradient\([^)]*\)/g, 'the selected block’s frame, the app icon’s gradient'],
  [/linear-gradient\(#000 0 0\)/g, 'a mask, which draws no color'],
]

const LITERAL =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|\boklch\((?!from[ _])|[,(_ ](?:white|black)[_ )]|\b(?:bg|text|fill|stroke|border|ring|from|to|via|outline|decoration|divide|shadow)-(?:white|black)\b/gi

test('no component writes out a color a theme should reach', () => {
  const found: string[] = []
  for (const file of sourceFiles()) {
    if (LEFT_ON_PURPOSE[file]) continue
    let text = readFileSync(new URL(file, SOURCE), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    if (file === 'styles/app.css') text = text.replace(/:root \{[^}]*\}\s*\.dark \{[^}]*\}/, '')
    for (const [pattern] of LINES_LEFT_ON_PURPOSE) text = text.replace(pattern, '')
    for (const [index, line] of text.split('\n').entries()) {
      for (const match of line.matchAll(LITERAL)) found.push(`${file}:${index + 1} ${match[0]}`)
    }
  }
  expect(found).toEqual([])
})

const SURFACES = COLOR_ROLES.filter((role) => role.kind === 'surface').map((role) => role.name)
const TEXT = COLOR_ROLES.filter((role) => role.kind === 'text').map((role) => role.name)

const MARKS_IN_TEXT_COLOR = [
  'components/ui/radio-group.tsx bg-primary-foreground',
  'components/ui/switch.tsx bg-primary-foreground',
  'components/ui/switch.tsx bg-foreground',
]

const ICONS_IN_A_FILL_COLOR = ['features/shell/update-button.tsx text-sidebar-primary']

test('no surface role is drawn as text, and no text role as a fill', () => {
  const name = (names: string[]) => names.toSorted((a, b) => b.length - a.length).join('|')
  const surfaceAsText = new RegExp(String.raw`(?<![\w-])text-(${name(SURFACES)})(?![\w-])`, 'g')
  const textAsFill = new RegExp(String.raw`(?<![\w-])bg-(${name(TEXT)})(?![\w/-])`, 'g')
  const found: string[] = []
  for (const file of sourceFiles()) {
    const text = readFileSync(new URL(file, SOURCE), 'utf8')
    for (const match of text.matchAll(surfaceAsText)) {
      if (!ICONS_IN_A_FILL_COLOR.includes(`${file} ${match[0]}`)) found.push(`${file} ${match[0]}`)
    }
    for (const match of text.matchAll(textAsFill)) {
      if (!MARKS_IN_TEXT_COLOR.includes(`${file} ${match[0]}`)) found.push(`${file} ${match[0]}`)
    }
  }
  expect(found.toSorted()).toEqual([])
})

test('a floating or raised surface is outlined in its opaque role, never in a tint of the text', () => {
  const found = sourceFiles().filter((file) =>
    /(?<![\w-])ring-foreground\/10\b/.test(readFileSync(new URL(file, SOURCE), 'utf8')),
  )
  expect(found).toEqual([])
})

test('words in a status color are drawn in its text role, not in its mark', () => {
  const found: string[] = []
  for (const file of sourceFiles()) {
    const text = readFileSync(new URL(file, SOURCE), 'utf8')
    for (const match of text.matchAll(/(?<![\w-])text-(?:destructive|success)(?![\w/-])/g)) {
      found.push(`${file} ${match[0]}`)
    }
  }
  expect(found).toEqual([])
})
