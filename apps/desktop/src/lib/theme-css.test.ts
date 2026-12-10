import { describe, expect, test } from 'bun:test'
import { STOCK_THEME, type Theme } from '@etlo/theme'
import { drawnThemeCss, keptRules, type ParsedRule } from '~/lib/theme-css'
import { previewedThemes } from '~shared/theme-choices'
import { beyondColors } from '~/lib/trust-screens'

function rule(kind: ParsedRule['kind'], text = '', rules: ParsedRule[] = []): ParsedRule {
  return { kind, text, rules }
}

function kept(parsed: ParsedRule) {
  return keptRules([parsed])[0]!.kept
}

const DROPPED: { probe: string; rule: ParsedRule }[] = [
  { probe: 'an import, which a constructed sheet ignores anyway', rule: rule('import', 'url("a.css")') },
  {
    probe: 'an at-rule the page doesn’t know (@namespace)',
    rule: rule('other', 'url(http://www.w3.org/1999/xhtml)'),
  },
  { probe: 'an at-rule the page doesn’t know (@page)', rule: rule('other', 'margin: 0px;') },
  { probe: 'an at-rule the page doesn’t know (@counter-style)', rule: rule('other') },
  {
    probe: 'a background from another host',
    rule: rule('style', 'background-image: url("https://x.test/a.png");'),
  },
  {
    probe: 'a URL the parser wrote out from an escape',
    rule: rule('style', 'background-image: url("https://x.test/escaped.png");'),
  },
  {
    probe: 'a value waiting on a variable, with a URL in it',
    rule: rule('style', 'background: var(--a) url("https://x.test/a.png");'),
  },
  { probe: 'a custom property holding a URL', rule: rule('style', '--picture: url(https://x.test/a.png);') },
  {
    probe: 'a font from another host',
    rule: rule('font-face', 'font-family: X; src: url("https://x.test/x.woff2");'),
  },
  { probe: 'a registered property starting as a URL', rule: rule('property', 'url("https://x.test/a.png")') },
  { probe: 'image-set() with strings', rule: rule('style', 'background-image: image-set("a.png" 1x);') },
  { probe: 'a keyframe that loads', rule: rule('keyframe', 'background-image: url("/a.png");') },
  { probe: 'nested declarations that load', rule: rule('declarations', 'background-image: url("/a.png");') },
]

const KEPT: { probe: string; rule: ParsedRule }[] = [
  { probe: 'a style rule', rule: rule('style', 'background: var(--sidebar);') },
  { probe: 'an inline picture', rule: rule('style', 'background-image: url("data:image/png;base64,iVBO");') },
  {
    probe: 'an inline font',
    rule: rule('font-face', 'font-family: X; src: url("data:font/woff2;base64,d09G");'),
  },
  { probe: 'a media rule', rule: rule('media', '(min-width: 40rem)', [rule('style', 'color: red;')]) },
  { probe: 'a supports rule', rule: rule('supports', '(display: grid)') },
  { probe: 'a container rule', rule: rule('container', '(min-width: 20rem)') },
  {
    probe: 'a layer and its statement',
    rule: rule('layer-block', 'mine', [rule('layer-statement', 'a, b')]),
  },
  { probe: 'keyframes', rule: rule('keyframes', 'pulse', [rule('keyframe', 'opacity: 0;')]) },
  { probe: 'a registered property', rule: rule('property', '0px') },
  { probe: 'a scope', rule: rule('scope', '[data-slot="card"]') },
  { probe: 'a starting style', rule: rule('starting-style') },
]

describe('the rules the page drops', () => {
  for (const { probe, rule } of DROPPED) {
    test(probe, () => expect(kept(rule)).toBe(false))
  }

  test('inside a rule it keeps, a nested rule that loads is dropped and the rest stays', () => {
    const media = rule('media', '(min-width: 40rem)', [
      rule('style', 'color: red;'),
      rule('style', 'background-image: url("https://x.test/a.png");'),
    ])
    expect(keptRules([media])).toEqual([
      {
        kept: true,
        rules: [
          { kept: true, rules: [] },
          { kept: false, rules: [] },
        ],
      },
    ])
  })

  test('a rule inside an at-rule the page doesn’t know goes with it', () => {
    expect(keptRules([rule('other', '', [rule('style', 'color: red;')])])).toEqual([
      { kept: false, rules: [] },
    ])
  })
})

describe('the rules the page keeps', () => {
  for (const { probe, rule } of KEPT) {
    test(probe, () => expect(kept(rule)).toBe(true))
  }
})

describe('where theme CSS is drawn', () => {
  const styled: Theme = {
    ...STOCK_THEME,
    id: 'neon',
    name: 'Neon',
    css: '[data-slot="sidebar"] { opacity: 0.9 }',
  }
  const local = { localPage: true, switchedOn: true, beyond: beyondColors(false) }

  test('in the local app’s page, switched on, with no trust screen shown', () => {
    expect(drawnThemeCss(styled, local)).toBe(styled.css)
  })

  test('not in a remote engine’s page or a browser tab, neither of which is the local app’s page', () => {
    expect(drawnThemeCss(styled, { ...local, localPage: false })).toBeUndefined()
  })

  test('not while it is switched off, in Settings or from the native menu', () => {
    expect(drawnThemeCss(styled, { ...local, switchedOn: false })).toBeUndefined()
  })

  test('not while a trust screen is shown', () => {
    expect(drawnThemeCss(styled, { ...local, beyond: beyondColors(true) })).toBeUndefined()
  })

  test('a previewed theme’s CSS, such as an agent’s proposal on its card, is off while a trust screen is shown', () => {
    const chosen = { light: STOCK_THEME, dark: STOCK_THEME }
    const previewed = previewedThemes(chosen, { theme: styled, appearance: undefined })

    expect(drawnThemeCss(previewed.light, local)).toBe(styled.css)
    expect(drawnThemeCss(previewed.light, { ...local, beyond: beyondColors(true) })).toBeUndefined()
    expect(drawnThemeCss(previewed.dark, { ...local, beyond: beyondColors(true) })).toBeUndefined()
  })

  test('not for a theme that carries none', () => {
    expect(drawnThemeCss(STOCK_THEME, local)).toBeUndefined()
    expect(drawnThemeCss({ ...styled, css: '  \n' }, local)).toBeUndefined()
  })
})
