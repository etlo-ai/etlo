import { expect, test } from 'bun:test'
import { BUILT_IN_THEMES } from '@etlo/theme'
import type { ExistingTheme, ThemeImport } from '~/lib/desktop'
import { importPrompt } from './theme-import'

const clay = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!

function offer(existing: ExistingTheme | undefined): ThemeImport {
  return { file: '{}', theme: { ...clay, id: 'harbor', name: 'Harbor' }, existing }
}

test('a theme nobody has is added as it is', () => {
  expect(importPrompt(offer(undefined))).toEqual({
    note: 'It is added to your themes.',
    buttons: [{ label: 'Import theme', choice: 'keep-both', primary: true }],
    css: undefined,
  })
})

test('a theme with the id of one of the person’s own offers keeping both first, and replacing', () => {
  expect(importPrompt(offer({ name: 'Old harbor', builtIn: false }))).toEqual({
    note: 'You have a theme with its id, “Old harbor”. Replace it with this one, or keep both and have this one as a copy.',
    buttons: [
      { label: 'Replace', choice: 'replace', primary: false },
      { label: 'Keep both', choice: 'keep-both', primary: true },
    ],
    css: undefined,
  })
})

test('a theme with a built-in theme’s id never offers to replace it', () => {
  const prompt = importPrompt(offer({ name: 'Clay', builtIn: true }))

  expect(prompt.buttons).toEqual([{ label: 'Import as a copy', choice: 'keep-both', primary: true }])
  expect(prompt.note).toContain('the built-in theme Clay, which stays as it is')
})

test('a theme that carries CSS says so before it is added, with the CSS to read', () => {
  const css = '[data-slot="sidebar"] { display: none }'
  const styled: ThemeImport = { ...offer(undefined), theme: { ...offer(undefined).theme, css } }
  expect(importPrompt(styled).css).toEqual({
    text: css,
    note: 'Harbor includes CSS that can restyle any part of the app. Read it before you add it.',
  })
})

test('a theme without CSS says nothing about it', () => {
  expect(importPrompt(offer(undefined)).css).toBeUndefined()
})
