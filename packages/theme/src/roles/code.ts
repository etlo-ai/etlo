import { parseColor } from '../color'
import { CONTRAST, type ColorRole, type FromSeeds } from '../role'
import { dimText, isLight, strongText, surface } from '../seeded'

const codeSurface = surface({ onLight: -0.015, onDark: 0.05 })

const STOCK_SURFACE = { light: '#ffffff', dark: '#151515' }

function hued<const Name extends string>(name: Name, stock: { light: string; dark: string }) {
  const away = (appearance: 'light' | 'dark') => {
    const color = parseColor(stock[appearance])
    const surfaceColor = parseColor(STOCK_SURFACE[appearance])
    if (!color || !surfaceColor) {
      throw new Error(`Built-in code role ${name} has an invalid ${appearance} color`)
    }
    return { color, by: color.l - surfaceColor.l }
  }
  const [onLight, onDark] = [away('light'), away('dark')]
  const fromSeeds: FromSeeds = ({ seeds, on }) => {
    const under = on[0] ?? seeds.background
    const { color, by } = isLight(under) ? onLight : onDark
    return { ...color, l: Math.min(1, Math.max(0, under.l + by)) }
  }
  return { name, kind: 'text', on: ['code'], contrast: CONTRAST.text, fromSeeds, stock } as const
}

export const CODE_ROLES = [
  {
    name: 'code',
    kind: 'surface',
    fromSeeds: codeSurface,
    stock: STOCK_SURFACE,
  },
  {
    name: 'code-foreground',
    kind: 'text',
    on: ['code'],
    contrast: CONTRAST.text,
    fromSeeds: strongText,
    stock: { light: '#1f2328', dark: '#e1e4e8' },
  },
  hued('code-keyword', { light: '#cf222e', dark: '#f97583' }),
  hued('code-string', { light: '#0a3069', dark: '#9ecbff' }),
  hued('code-number', { light: '#0550ae', dark: '#79b8ff' }),
  hued('code-function', { light: '#8250df', dark: '#b392f0' }),
  {
    name: 'code-comment',
    kind: 'text',
    on: ['code'],
    contrast: CONTRAST.text,
    fromSeeds: dimText({ onLight: 0.5, onDark: 0.5 }),
    stock: { light: '#6e7781', dark: '#76808a' },
  },
  hued('code-tag', { light: '#116329', dark: '#85e89d' }),
  hued('code-variable', { light: '#953800', dark: '#ffab70' }),
  hued('code-invalid', { light: '#82071e', dark: '#fdaeb7' }),
] as const satisfies readonly ColorRole[]
