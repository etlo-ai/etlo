import { utf8Length } from './text'

export const THEME_CSS_LIMIT = 64 * 1024

const ESCAPE = /\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?|([^]))/gi

export function cssUnescaped(text: string) {
  if (!text.includes('\\')) return text
  return text.replaceAll(ESCAPE, (_escape, hex: string | undefined, char: string | undefined) => {
    if (hex === undefined) return char === '\n' ? '' : (char ?? '')
    const code = Number.parseInt(hex, 16)
    const valid = code !== 0 && code <= 0x10_ffff && (code < 0xd8_00 || code > 0xdf_ff)
    return String.fromCodePoint(valid ? code : 0xff_fd)
  })
}

function withoutComments(text: string) {
  return text.replaceAll(/\/\*[^]*?(?:\*\/|$)/g, '')
}

const LOADING = /(?<![\w-])(?:@import|(?:url|src)\((?!\s*['"]?\s*data:)|(?:-webkit-)?image-set\(|image\()/gi

const QUOTED = 60

function partAt(text: string, index: number) {
  const rest = text.slice(index)
  const end = rest.startsWith('@') ? rest.search(/;|$/) : rest.search(/\)|$/) + 1
  const part = rest.slice(0, Math.max(end, 1)).trim()
  return part.length > QUOTED ? `${part.slice(0, QUOTED)}…` : part
}

function loadingProblem(part: string) {
  const name = part.toLowerCase()
  if (name.startsWith('@import')) {
    return `${part} loads another stylesheet, and theme CSS loads nothing. Write the rules into the theme's CSS itself.`
  }
  if (name.startsWith('url(') || name.startsWith('src(')) {
    return `${part} loads from an address, and theme CSS loads nothing. Use a color role's variable, a gradient, or the picture inline as a data: URL.`
  }
  return `${part} can load pictures from an address, and theme CSS loads nothing. Use url() with a data: URL instead.`
}

export function themeCssProblems(css: string): string[] {
  const problems: string[] = []
  const bytes = utf8Length(css)
  if (bytes > THEME_CSS_LIMIT) {
    problems.push(
      `is ${Math.ceil(bytes / 1024)} KB, more than the ${THEME_CSS_LIMIT / 1024} KB theme CSS may hold. Make it shorter: what the seeds, the color roles and the fonts set needs no CSS.`,
    )
  }
  const parts = new Set<string>()
  const unescaped = cssUnescaped(css)
  const variants = css.includes('/*') ? [unescaped, cssUnescaped(withoutComments(css))] : [unescaped]
  for (const text of variants) {
    for (const match of text.matchAll(LOADING)) parts.add(partAt(text, match.index))
  }
  for (const part of parts) problems.push(loadingProblem(part))
  return problems
}
