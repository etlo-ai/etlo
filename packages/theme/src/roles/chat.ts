import { CONTRAST, type ColorRole } from '../role'
import { strongText, surface } from '../seeded'

export const CHAT_ROLES = [
  {
    name: 'message',
    kind: 'surface',
    fromSeeds: surface({ onLight: -0.035, onDark: 0.124 }),
    stock: { light: '#f6f8fa', dark: '#272b31' },
  },
  {
    name: 'message-foreground',
    kind: 'text',
    on: ['message'],
    contrast: CONTRAST.text,
    fromSeeds: strongText,
    stock: { light: '#1f2328', dark: '#f2f4f7' },
  },
] as const satisfies readonly ColorRole[]
