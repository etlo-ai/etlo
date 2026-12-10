import { oklabOfRgb } from './color'

interface Drawn {
  lab: readonly [number, number, number]
  alpha: number
}

const SAME = 0.002
const ALPHA_SLACK = 0.01

const NUMBER = /^(?:[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?%?|none)$/
// CSS: a computed color is written in the space it was worked out in: rgb() for a hex color, oklch() for an oklch() one, and oklab() or color(srgb …) for a color-mix() in that space.
const CALL = /^(rgba?|oklch|oklab|color)\((.*)\)$/i
const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

function numberOf(text: string, whole: number) {
  if (text === 'none') return 0
  return text.endsWith('%') ? (Number(text.slice(0, -1)) / 100) * whole : Number(text)
}

function fromChannels(rgb: [number, number, number], alpha: number): Drawn {
  return { lab: oklabOfRgb(rgb), alpha }
}

function fromPolar(l: number, c: number, h: number): [number, number, number] {
  return [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)]
}

function fromHex(digits: string): Drawn {
  const long = digits.length <= 4 ? digits.replace(/./g, '$&$&') : digits
  const channel = (index: number) => Number.parseInt(long.slice(index * 2, index * 2 + 2), 16)
  return fromChannels([channel(0), channel(1), channel(2)], long.length === 8 ? channel(3) / 255 : 1)
}

function readDrawn(text: string): Drawn | undefined {
  const trimmed = text.trim().toLowerCase()
  if (trimmed === 'transparent') return { lab: [0, 0, 0], alpha: 0 }
  const hex = HEX.exec(trimmed)?.[1]
  if (hex) return fromHex(hex)
  const call = CALL.exec(trimmed)
  if (!call) return undefined
  const [, name = '', inside = ''] = call
  const [main = '', opacity] = inside.split('/')
  const words = main.replaceAll(',', ' ').trim().split(/\s+/)
  const alphaText =
    opacity?.trim() ?? (words.length === 4 && name.startsWith('rgb') ? words.pop() : undefined)
  const space = name === 'color' ? words.shift() : undefined
  const values = words.map((word) => (NUMBER.test(word) ? word : undefined))
  if (values.length !== 3 || values.some((value) => value === undefined)) return undefined
  if (alphaText !== undefined && !NUMBER.test(alphaText)) return undefined
  const alpha = alphaText === undefined ? 1 : numberOf(alphaText, 1)
  const [one = '', two = '', three = ''] = values as string[]
  switch (name) {
    case 'rgb':
    case 'rgba':
      return fromChannels([numberOf(one, 255), numberOf(two, 255), numberOf(three, 255)], alpha)
    case 'oklch':
      return { lab: fromPolar(numberOf(one, 1), numberOf(two, 0.4), numberOf(three, 1)), alpha }
    case 'oklab':
      return { lab: [numberOf(one, 1), numberOf(two, 0.4), numberOf(three, 0.4)], alpha }
    default:
      if (space !== 'srgb') return undefined
      return fromChannels([numberOf(one, 1) * 255, numberOf(two, 1) * 255, numberOf(three, 1) * 255], alpha)
  }
}

export function drawnIn(drawn: string, color: string): number | undefined {
  const seen = readDrawn(drawn)
  const own = readDrawn(color)
  if (!seen || !own || seen.alpha <= 0 || own.alpha <= 0) return undefined
  const [l, a, b] = seen.lab
  const [ownL, ownA, ownB] = own.lab
  if (Math.hypot(l - ownL, a - ownA, b - ownB) > SAME) return undefined
  const share = seen.alpha / own.alpha
  return share > 1 + ALPHA_SLACK ? undefined : Math.min(1, share)
}
