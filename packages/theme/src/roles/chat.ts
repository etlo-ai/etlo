import { CONTRAST, type ColorRole } from '../role'
import { strongText, surface } from '../seeded'

export const CHAT_ROLES = [
  {
    name: 'message',
    kind: 'surface',
    fromSeeds: surface({ onLight: -0.035, onDark: 0.124 }),
    stock: { light: '#f5f5f5', dark: '#2f3345' },
  },
  {
    name: 'message-foreground',
    kind: 'text',
    on: ['message'],
    contrast: CONTRAST.text,
    fromSeeds: strongText,
    stock: { light: '#0d0d0d', dark: '#edf0f7' },
  },
] as const satisfies readonly ColorRole[]
