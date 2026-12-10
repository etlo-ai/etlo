import { CONTRAST, type ColorRole, type FromSeeds, type WorkingOut } from '../role'
import { isLight } from '../seeded'

const arc: FromSeeds = ({ seeds, earlier }) => ({
  ...earlier('info'),
  l: isLight(seeds.background) ? 0.3 : 0.9,
  alpha: 1,
})

function halo({ seeds, earlier }: WorkingOut) {
  const info = earlier('info')
  return isLight(seeds.background)
    ? { ...info, l: 0.96, c: Math.min(info.c, 0.03), alpha: 1 }
    : { ...info, alpha: 0.08 }
}

export const EDITOR_ROLES = [
  {
    name: 'agent-arc',
    kind: 'mark',
    on: ['background'],
    contrast: CONTRAST.asPicked,
    fromSeeds: arc,
    stock: { light: '#2a1d94', dark: '#ddd8ff' },
  },
  {
    name: 'frame-halo',
    kind: 'mark',
    on: ['background'],
    contrast: CONTRAST.asPicked,
    fromSeeds: halo,
    stock: { light: '#f1eeff', dark: 'oklch(0.606 0.25 292.717 / 8%)' },
  },
] as const satisfies readonly ColorRole[]
