import type { ThemeAppearance } from './role'
import { cssUnescaped } from './theme-css'
import { utf8Length } from './text'

export const TINT_FLOOR = 60

export const BLUR_RANGE = { min: 0, max: 40 } as const

export const GRADIENT_STOPS = { min: 2, max: 8 } as const

export const GLASS_ROLES = ['background', 'sidebar', 'card'] as const

export type GlassRole = (typeof GLASS_ROLES)[number]

export const BACKDROP_IMAGE_LIMIT = 8 * 1024 * 1024

export const BACKDROP_IMAGE_TYPES = {
  jpeg: { media: 'image/jpeg', extensions: ['jpg', 'jpeg'], name: 'JPEG' },
  png: { media: 'image/png', extensions: ['png'], name: 'PNG' },
  webp: { media: 'image/webp', extensions: ['webp'], name: 'WebP' },
} as const

export type BackdropImageType = keyof typeof BACKDROP_IMAGE_TYPES

export interface GradientStop {
  color: string
  at: number
}

type CssPixels = number

type Percent = number

export interface BackdropGradient {
  // CSS: degrees as linear-gradient() reads them, 0 running bottom to top and 90 left to right.
  angle: number
  stops: GradientStop[]
}

type SvgMarkup = string

export interface ThemeBackdrop {
  image?: string
  gradient?: BackdropGradient
  scene?: SvgMarkup
  blur: CssPixels
  tint: Percent
}

export interface ResolvedBackdrop {
  image?: string
  gradient?: BackdropGradient
  scene?: SvgMarkup
  blur: CssPixels
  tint: Percent
  glass: Record<GlassRole, string>
}

const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/
const NAME_LENGTH = 64

function extensionOf(name: string) {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

function typeOfName(name: string): BackdropImageType | undefined {
  const extension = extensionOf(name)
  return (Object.keys(BACKDROP_IMAGE_TYPES) as BackdropImageType[]).find((type) =>
    (BACKDROP_IMAGE_TYPES[type].extensions as readonly string[]).includes(extension),
  )
}

export function isBackdropImageName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= NAME_LENGTH &&
    PLAIN_NAME.test(value) &&
    typeOfName(value) !== undefined
  )
}

function startsWith(bytes: Uint8Array, prefix: readonly number[], offset = 0) {
  return prefix.every((byte, index) => bytes[offset + index] === byte)
}

export function backdropImageType(bytes: Uint8Array): BackdropImageType | undefined {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg'
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return 'webp'
  }
  return undefined
}

function megabytes(bytes: number) {
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`
}

export function backdropImageProblem(name: string, bytes: Uint8Array): string | undefined {
  if (!isBackdropImageName(name)) {
    return `${JSON.stringify(name)} is not a name a backdrop image can have: a plain file name ending in .jpg, .png or .webp.`
  }
  if (bytes.length > BACKDROP_IMAGE_LIMIT) {
    return `${name} is ${megabytes(bytes.length)}, over the ${megabytes(BACKDROP_IMAGE_LIMIT)} a backdrop image may be. Pick a smaller picture, or save this one smaller.`
  }
  const type = backdropImageType(bytes)
  if (!type) return `${name} is not a JPEG, PNG or WebP picture. Pick a picture of one of those kinds.`
  if (typeOfName(name) !== type) {
    const { name: kind, extensions } = BACKDROP_IMAGE_TYPES[type]
    const named = `${name.slice(0, name.lastIndexOf('.'))}.${extensions[0]}`
    return `${name} holds a ${kind} picture, so its name must end in .${extensions[0]}: rename it ${named}.`
  }
  return undefined
}

export function backdropImageName(variant: ThemeAppearance, type: BackdropImageType) {
  return `backdrop-${variant}.${BACKDROP_IMAGE_TYPES[type].extensions[0]}`
}

export function backdropImageMedia(name: string): string | undefined {
  const type = typeOfName(name)
  return type && BACKDROP_IMAGE_TYPES[type].media
}

export const BACKDROP_KINDS = ['image', 'gradient', 'scene'] as const

export const SCENE_LIMIT = 256 * 1024

const SVG_ROOT = /^(?:<\?xml[^>]*\?>\s*)?<svg[\s>]/

const HALF_A_CHARACTER = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const SCENE_TOKEN =
  /<!--[^]*?(?:-->|$)|<!\[CDATA\[[^]*?(?:\]\]>|$)|<(?:[^>"']|"[^"]*"|'[^']*')*>|<[^]*|[^<]+/g

const CHARACTER_REFERENCE = /&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|amp|quot|apos));/gi

const NAMED_CHARACTERS: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

const SCENE_LOADING =
  /(?<![\w-])(?:@import|(?:url|src)\((?![\t\n\f\r ]*['"]?[\t\n\f\r ]*(?:#|data:))|(?:-webkit-)?image-set\(|image\(|(?:xlink:)?href\s*=(?![\t\n\f\r ]*['"]?[\t\n\f\r ]*(?:#|data:))|src\s*=(?![\t\n\f\r ]*['"]?[\t\n\f\r ]*data:))/gi

const ELEMENT_NAME = /<\s*(?:[\w.-]+:)?([^\s/>:]+)/g

const EVENT_HANDLER = /(?<![\w.:-])(?:[\w.-]+:)?on[a-z][\w.-]*(?=\s*=)/gi

const QUOTED_VALUE = /"[^"]*"|'[^']*'/g

const CSS_MOTION = /(?<![\w-])(?:@(?:-webkit-)?keyframes|(?:-webkit-)?animation(?:-name)?\s*:)/i

const CSS_COMMENT = /\/\*[^]*?(?:\*\/|$)/g

const STOPS_FOR_REDUCED_MOTION = /@media[^{]*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i

export const SCENE_STILL_RULE = '@media (prefers-reduced-motion: reduce) { * { animation: none !important } }'

const SMIL_ELEMENTS = new Set(['animate', 'animatetransform', 'animatemotion', 'animatecolor', 'set'])

const RUNNING_ELEMENTS: Record<string, string> = {
  script:
    'holds a <script>, and a scene runs nothing. Take the script out: draw with shapes, and move them with CSS in the scene’s <style>.',
  foreignobject:
    'holds a <foreignObject>, and a scene is SVG alone. Draw that part with SVG shapes and <text> instead.',
}

const QUOTED = 60

function quoted(part: string) {
  return part.length > QUOTED ? `${part.slice(0, QUOTED)}…` : part
}

function xmlDecoded(text: string) {
  if (!text.includes('&')) return text
  return text.replaceAll(
    CHARACTER_REFERENCE,
    (_reference, decimal: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (named !== undefined) return NAMED_CHARACTERS[named.toLowerCase()] ?? _reference
      const code = decimal === undefined ? Number.parseInt(hex ?? '', 16) : Number.parseInt(decimal, 10)
      const valid = code !== 0 && code <= 0x10_ffff && (code < 0xd8_00 || code > 0xdf_ff)
      return String.fromCodePoint(valid ? code : 0xff_fd)
    },
  )
}

function localName(tag: string) {
  return /^<\/?\s*(?:[\w.-]+:)?([^\s/>:]+)/.exec(tag)?.[1]?.toLowerCase() ?? ''
}

interface SceneAsRead {
  tags: string[]
  read: string[]
  css: string
}

function sceneAsRead(scene: string): SceneAsRead {
  const tags: string[] = []
  const read: string[] = []
  const css: string[] = []
  const open: string[] = []
  let lost = false
  for (const [token] of scene.matchAll(SCENE_TOKEN)) {
    const inStyle = lost || open.includes('style')
    if (token.startsWith('<!--')) {
      if (inStyle) read.push(token)
      continue
    }
    const cdata = token.startsWith('<![CDATA[')
    if (cdata || !token.startsWith('<')) {
      if (!inStyle) continue
      const text = cdata ? token : xmlDecoded(token)
      read.push(text)
      css.push(text)
      continue
    }
    tags.push(token)
    read.push(xmlDecoded(token))
    if (!token.endsWith('>')) {
      lost = true
      css.push(token)
    } else if (token.startsWith('</')) {
      if (open.pop() !== localName(token)) lost = true
    } else if (!/^<[?!]/.test(token) && !token.endsWith('/>')) {
      open.push(localName(token))
    }
  }
  return { tags, read, css: css.join('\n').replaceAll(CSS_COMMENT, '') }
}

function collectLoading(text: string, parts: Set<string>) {
  for (const match of text.matchAll(SCENE_LOADING)) {
    const part = text.slice(match.index).split(/[\s>)]/)[0] ?? ''
    parts.add(quoted(part))
  }
}

function loadingProblems({ read }: SceneAsRead) {
  const parts = new Set<string>()
  for (const text of read) {
    collectLoading(text, parts)
    const unescaped = cssUnescaped(text)
    if (unescaped !== text) collectLoading(unescaped, parts)
  }
  return [...parts].map(
    (part) =>
      `loads from an address at ${part}, and a scene loads nothing. Point it at something inside the picture, such as url(#paper), or at a data: URL.`,
  )
}

function markupProblems({ tags }: SceneAsRead) {
  const unquoted = tags.map((tag) => tag.replaceAll(QUOTED_VALUE, '""'))
  const elements = new Set(
    unquoted.flatMap((tag) =>
      [...tag.matchAll(ELEMENT_NAME)].flatMap(([, name]) => (name ? [name.toLowerCase()] : [])),
    ),
  )
  const handlers = new Set(unquoted.flatMap((tag) => [...tag.matchAll(EVENT_HANDLER)].map(([name]) => name)))
  const smil = [...elements].filter((name) => SMIL_ELEMENTS.has(name))
  return [
    ...[...elements].flatMap((name) => RUNNING_ELEMENTS[name] ?? []),
    ...[...handlers].map(
      (name) =>
        `has an event handler, ${name}=, and a scene runs nothing. Take the attribute out; a scene moves only with CSS in its <style>.`,
    ),
    ...smil.map(
      (name) =>
        `moves with <${name}>, which nothing can stop for someone who asks the system for reduced motion. Move it with CSS @keyframes in the scene’s <style> instead, and add ${SCENE_STILL_RULE}.`,
    ),
  ]
}

function motionProblems({ read, css }: SceneAsRead) {
  const moves = read.some((text) => CSS_MOTION.test(cssUnescaped(text)))
  if (!moves || STOPS_FOR_REDUCED_MOTION.test(cssUnescaped(css))) return []
  return [
    `moves with CSS but never stands still for someone who asks the system for reduced motion. Add ${SCENE_STILL_RULE} to its <style>.`,
  ]
}

export function sceneProblems(scene: string): string[] {
  const problems: string[] = []
  const bytes = utf8Length(scene)
  if (bytes > SCENE_LIMIT) {
    problems.push(
      `is ${Math.ceil(bytes / 1024)} KB, more than the ${SCENE_LIMIT / 1024} KB a scene may hold. Draw it with fewer shapes, or round its numbers.`,
    )
  }
  const trimmedStart = scene.trimStart()
  if (!SVG_ROOT.test(trimmedStart)) {
    problems.push(
      `must be an SVG picture as text, starting with "<svg". It starts ${JSON.stringify(quoted(trimmedStart))}.`,
    )
  }
  if (HALF_A_CHARACTER.test(scene)) {
    problems.push(
      'holds half of a character (a lone surrogate), which no page can draw. Write the character whole, or take it out.',
    )
  }
  const asRead = sceneAsRead(scene)
  return [...problems, ...loadingProblems(asRead), ...markupProblems(asRead), ...motionProblems(asRead)]
}

const LEFT_UNESCAPED = { '(': '%28', ')': '%29', "'": '%27' } as const

const SCENES_ENCODED_KEPT = 4

const encodedScenes = new Map<string, string>()

export function sceneCss(scene: string) {
  const kept = encodedScenes.get(scene)
  if (kept !== undefined) return kept
  const escaped = encodeURIComponent(scene).replaceAll(
    /[()']/g,
    (char) => LEFT_UNESCAPED[char as keyof typeof LEFT_UNESCAPED],
  )
  const css = `url("data:image/svg+xml,${escaped}")`
  encodedScenes.set(scene, css)
  if (encodedScenes.size > SCENES_ENCODED_KEPT) {
    const oldest = encodedScenes.keys().next().value
    if (oldest !== undefined) encodedScenes.delete(oldest)
  }
  return css
}

export function gradientCss(gradient: BackdropGradient) {
  const stops = gradient.stops.map((stop) => `${stop.color} ${stop.at}%`)
  return `linear-gradient(${gradient.angle}deg, ${stops.join(', ')})`
}
