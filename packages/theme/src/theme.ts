import {
  BACKDROP_KINDS,
  BLUR_RANGE,
  GRADIENT_STOPS,
  TINT_FLOOR,
  isBackdropImageName,
  sceneProblems,
  type BackdropGradient,
  type GradientStop,
  type ThemeBackdrop,
} from './backdrop'
import { COLOR_FORMS, parseColor } from './color'
import { FONT_NAME_FORM, isFontName } from './font'
import { RADIUS_RANGE, STOCK_RADIUS, isRadius } from './radius'
import { DEFAULT_CONTRAST } from './role'
import { COLOR_ROLES, colorRole, type ColorRoleName } from './roles'
import { themeCssProblems } from './theme-css'

export const THEME_VERSION = 1

export const WORKING_OUT_VERSION = 1

interface ThemeSeeds {
  accent: string
  contrast: number
}

interface VariantSeeds {
  background: string
  accent?: string
}

interface ThemeFonts {
  interface?: string
  code?: string
  heading?: string
}

export interface ThemeVariant {
  seeds: VariantSeeds
  colors: Partial<Record<ColorRoleName, string>>
  backdrop?: ThemeBackdrop
}

export interface Theme {
  version: number
  workingOut: number
  id: string
  name: string
  seeds: ThemeSeeds
  fonts?: ThemeFonts
  radius?: number
  light?: ThemeVariant
  dark?: ThemeVariant
  css?: string
}

export interface ThemeProblem {
  key: string
  message: string
}

type Refuse = (key: string, message: string) => void

type ReadKey<Value> = (value: unknown, key: string, refuse: Refuse) => Value | undefined

interface KeyReader<Value> {
  required: boolean
  read: ReadKey<Value>
}

type KeyReaders<Shape> = { [Key in keyof Shape]-?: KeyReader<Shape[Key]> }

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ID_LENGTH = 64
const NAME_LENGTH = 80

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function versionReader(what: string, newest: number): KeyReader<number> {
  return {
    required: true,
    read(value, key, refuse) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        refuse(key, `must be a whole number from 1 to ${newest}, the version of ${what}. Write ${newest}.`)
        return undefined
      }
      if (value > newest) {
        refuse(
          key,
          `is ${value}, and this version of Etlo reads ${what} up to version ${newest}. The theme was made by a newer version of Etlo: update Etlo to use it.`,
        )
        return undefined
      }
      return value
    },
  }
}

export function isThemeId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= ID_LENGTH && SLUG.test(value)
}

function readId(value: unknown, key: string, refuse: Refuse): string | undefined {
  if (isThemeId(value)) return value
  refuse(
    key,
    `must be a plain slug of at most ${ID_LENGTH} characters: lowercase letters and digits, with single hyphens between them, such as "warm-paper".`,
  )
  return undefined
}

function readName(value: unknown, key: string, refuse: Refuse): string | undefined {
  if (typeof value === 'string' && value !== '' && value === value.trim() && value.length <= NAME_LENGTH) {
    return value
  }
  refuse(key, `must be the theme's name as text: 1 to ${NAME_LENGTH} characters with no space at either end.`)
  return undefined
}

function readColors(value: unknown, key: string, refuse: Refuse): ThemeVariant['colors'] | undefined {
  if (!isRecord(value)) {
    refuse(
      key,
      `must be an object of color roles and their colors, such as { "card": "#fff8f0" }, or {} when none is set by hand.`,
    )
    return undefined
  }
  const colors: ThemeVariant['colors'] = {}
  for (const [name, color] of Object.entries(value)) {
    const role = colorRole(name)
    if (!role) {
      const names = COLOR_ROLES.map((role) => role.name).join(', ')
      refuse(`${key}.${name}`, `is not a color role. Remove it or use one of: ${names}.`)
      continue
    }
    const parsed = typeof color === 'string' ? parseColor(color) : undefined
    if (!parsed) {
      refuse(`${key}.${name}`, `must be ${COLOR_FORMS}. ${JSON.stringify(color)} is neither.`)
    } else if (role.kind === 'surface' && parsed.alpha < 1) {
      refuse(
        `${key}.${name}`,
        `must be opaque: ${name} is a surface, and what is drawn on it is kept readable against its color. Remove the opacity from ${JSON.stringify(color)}.`,
      )
    } else {
      colors[role.name as ColorRoleName] = color as string
    }
  }
  return colors
}

function readSeedColor(what: string): ReadKey<string> {
  return (value, key, refuse) => {
    const parsed = typeof value === 'string' ? parseColor(value) : undefined
    if (!parsed) {
      refuse(key, `must be ${what}: ${COLOR_FORMS}. ${JSON.stringify(value)} is neither.`)
      return undefined
    }
    if (parsed.alpha < 1) {
      refuse(
        key,
        `must be opaque: surfaces are made from it. Remove the opacity from ${JSON.stringify(value)}.`,
      )
      return undefined
    }
    return value as string
  }
}

function readContrast(value: unknown, key: string, refuse: Refuse): number | undefined {
  if (typeof value === 'number' && value >= 0 && value <= 100) return value
  refuse(
    key,
    `must be a number from 0 to 100: how far text and lines stand from what they are drawn on. Write ${DEFAULT_CONTRAST} for the usual contrast; a higher number asks for more.`,
  )
  return undefined
}

function objectReader<Shape>(
  readers: KeyReaders<Shape>,
  holder: string,
  whatItHolds: string,
): ReadKey<Shape> {
  return (value, key, refuse) => {
    if (!isRecord(value)) {
      refuse(key, `must be an object holding ${whatItHolds}.`)
      return undefined
    }
    return readKeys(value, readers, `${key}.`, holder, refuse)
  }
}

const THEME_SEED_KEYS: KeyReaders<ThemeSeeds> = {
  accent: { required: true, read: readSeedColor("the theme's accent color") },
  contrast: { required: true, read: readContrast },
}

const VARIANT_SEED_KEYS: KeyReaders<VariantSeeds> = {
  background: { required: true, read: readSeedColor("the variant's background color") },
  accent: { required: false, read: readSeedColor('an accent color for this variant alone') },
}

function rangeReader(min: number, max: number, what: string): ReadKey<number> {
  return (value, key, refuse) => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) return value
    refuse(key, `must be a number from ${min} to ${max}: ${what}. ${JSON.stringify(value)} is not one.`)
    return undefined
  }
}

const readStopColor = readSeedColor("the stop's color")

const STOP_KEYS: KeyReaders<GradientStop> = {
  color: { required: true, read: readStopColor },
  at: {
    required: true,
    read: rangeReader(0, 100, 'where along the gradient the color is reached, 0 at its start'),
  },
}

const readStop = objectReader(STOP_KEYS, 'A stop', `"color", a color, and "at", a number from 0 to 100`)

function readStops(value: unknown, key: string, refuse: Refuse): GradientStop[] | undefined {
  if (!Array.isArray(value) || value.length < GRADIENT_STOPS.min || value.length > GRADIENT_STOPS.max) {
    refuse(
      key,
      `must be a list of ${GRADIENT_STOPS.min} to ${GRADIENT_STOPS.max} stops, each { "color": "#1d3557", "at": 0 }, from the gradient's start to its end.`,
    )
    return undefined
  }
  const stops: GradientStop[] = []
  let whole = true
  for (const [index, held] of value.entries()) {
    const stop = readStop(held, `${key}.${index}`, refuse)
    if (!stop || stop.color === undefined || stop.at === undefined) {
      whole = false
      continue
    }
    const before = stops.at(-1)
    if (before && stop.at < before.at) {
      refuse(
        `${key}.${index}.at`,
        `is ${stop.at}, before the stop ahead of it at ${before.at}. List the stops in order.`,
      )
      whole = false
    }
    stops.push(stop)
  }
  return whole ? stops : undefined
}

const GRADIENT_KEYS: KeyReaders<BackdropGradient> = {
  angle: {
    required: true,
    read: rangeReader(0, 360, 'the direction in degrees, 0 running bottom to top and 90 left to right'),
  },
  stops: { required: true, read: readStops },
}

function readImageName(value: unknown, key: string, refuse: Refuse): string | undefined {
  if (isBackdropImageName(value)) return value
  refuse(
    key,
    `must be the plain file name of a JPEG, PNG or WebP picture in the theme's folder, such as "backdrop-dark.jpg": no folder, no leading dot. ${JSON.stringify(value)} is not one.`,
  )
  return undefined
}

function readScene(value: unknown, key: string, refuse: Refuse): string | undefined {
  if (typeof value !== 'string') {
    refuse(key, `must be an SVG picture as text, starting with "<svg". ${JSON.stringify(value)} is not text.`)
    return undefined
  }
  const problems = sceneProblems(value)
  for (const problem of problems) refuse(key, problem)
  return problems.length > 0 ? undefined : value
}

const BACKDROP_KEYS: KeyReaders<ThemeBackdrop> = {
  image: { required: false, read: readImageName },
  scene: { required: false, read: readScene },
  gradient: {
    required: false,
    read: objectReader(
      GRADIENT_KEYS,
      'A gradient',
      `the gradient as data: "angle", a number of degrees, and "stops", a list of { "color", "at" }. A CSS string is not read`,
    ),
  },
  blur: {
    required: true,
    read: rangeReader(BLUR_RANGE.min, BLUR_RANGE.max, 'how much the backdrop is blurred, in pixels'),
  },
  tint: {
    required: true,
    read: rangeReader(
      TINT_FLOOR,
      100,
      `how much of its own color a surface keeps over the backdrop, as a percentage. Under ${TINT_FLOOR} the picture could take the text from it`,
    ),
  },
}

function readBackdrop(value: unknown, key: string, refuse: Refuse): ThemeBackdrop | undefined {
  const backdrop = objectReader(
    BACKDROP_KEYS,
    'A backdrop',
    `"image", "gradient" or "scene", "blur" and "tint"`,
  )(value, key, refuse)
  if (!backdrop || !isRecord(value)) return backdrop
  if (BACKDROP_KINDS.filter((kind) => value[kind] !== undefined).length !== 1) {
    refuse(
      key,
      `must hold one of "image", a picture in the theme's folder, "gradient", or "scene", an SVG picture as text: never two and not none. Leave the backdrop out for none.`,
    )
    return undefined
  }
  return backdrop
}

const VARIANT_KEYS: KeyReaders<ThemeVariant> = {
  seeds: {
    required: true,
    read: objectReader(
      VARIANT_SEED_KEYS,
      "A variant's seeds",
      `the variant's seeds: "background", a background color such as "#fbf7f1", and optionally "accent"`,
    ),
  },
  colors: { required: true, read: readColors },
  backdrop: { required: false, read: readBackdrop },
}

function readFont(value: unknown, key: string, refuse: Refuse): string | undefined {
  if (isFontName(value)) return value
  refuse(
    key,
    `must be ${FONT_NAME_FORM}. ${JSON.stringify(value)} is not one. Leave the key out for the stock look's font.`,
  )
  return undefined
}

const FONT_KEYS: KeyReaders<ThemeFonts> = {
  interface: { required: false, read: readFont },
  code: { required: false, read: readFont },
  heading: { required: false, read: readFont },
}

function readRadius(value: unknown, key: string, refuse: Refuse): number | undefined {
  if (isRadius(value)) return value
  refuse(
    key,
    `must be a number of pixels from ${RADIUS_RANGE.min} to ${RADIUS_RANGE.max}: the corner radius, ${RADIUS_RANGE.min} for square corners. ${JSON.stringify(value)} is not one. Write ${STOCK_RADIUS} for the stock look's, or leave the key out.`,
  )
  return undefined
}

function readCss(value: unknown, key: string, refuse: Refuse): string | undefined {
  if (typeof value !== 'string') {
    refuse(key, `must be the theme's CSS as text, or left out when the theme has none.`)
    return undefined
  }
  const problems = themeCssProblems(value)
  for (const problem of problems) refuse(key, problem)
  return problems.length > 0 ? undefined : value
}

function readVariant(value: unknown, key: string, refuse: Refuse): ThemeVariant | undefined {
  if (!isRecord(value)) {
    refuse(
      key,
      `must be an object holding the variant's "seeds" and "colors", or left out when the theme has no ${key} variant.`,
    )
    return undefined
  }
  return readKeys(value, VARIANT_KEYS, `${key}.`, 'A variant', refuse)
}

const THEME_KEYS: KeyReaders<Theme> = {
  version: versionReader("a theme's shape", THEME_VERSION),
  workingOut: versionReader('the working-out of colors', WORKING_OUT_VERSION),
  id: { required: true, read: readId },
  name: { required: true, read: readName },
  seeds: {
    required: true,
    read: objectReader(
      THEME_SEED_KEYS,
      "A theme's seeds",
      `the theme's seeds: "accent", a color, and "contrast", a number from 0 to 100`,
    ),
  },
  fonts: {
    required: false,
    read: objectReader(
      FONT_KEYS,
      "A theme's fonts",
      `the theme's fonts: "interface", "code" and "heading", each the name of a font such as "Inter", and any of them left out`,
    ),
  },
  radius: { required: false, read: readRadius },
  light: { required: false, read: readVariant },
  dark: { required: false, read: readVariant },
  css: { required: false, read: readCss },
}

function readKeys<Shape>(
  value: Record<string, unknown>,
  readers: KeyReaders<Shape>,
  prefix: string,
  holder: string,
  refuse: Refuse,
): Shape {
  const known = Object.keys(readers)
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) {
      refuse(
        prefix + key,
        `is not a key this version of Etlo reads here. Remove it; the keys are ${known.join(', ')}.`,
      )
    }
  }
  const read: Record<string, unknown> = {}
  for (const [key, reader] of Object.entries<KeyReader<unknown>>(readers)) {
    if (value[key] === undefined) {
      if (reader.required) refuse(prefix + key, `is missing. ${holder} must hold it.`)
      continue
    }
    const held = reader.read(value[key], prefix + key, refuse)
    if (held !== undefined) read[key] = held
  }
  return read as Shape
}

export function readTheme(value: unknown): { theme: Theme } | { problems: ThemeProblem[] } {
  const problems: ThemeProblem[] = []
  const refuse: Refuse = (key, message) => void problems.push({ key, message: `${key}: ${message}` })
  if (!isRecord(value)) {
    refuse(
      'theme',
      'must be an object with the keys version, workingOut, id, name, seeds, and light or dark.',
    )
    return { problems }
  }
  const theme = readKeys(value, THEME_KEYS, '', 'A theme', refuse)
  if (value.light === undefined && value.dark === undefined) {
    refuse(
      'theme',
      'has no variant. Add "light", "dark" or both, each an object holding "seeds" and "colors".',
    )
  }
  return problems.length > 0 ? { problems } : { theme }
}
