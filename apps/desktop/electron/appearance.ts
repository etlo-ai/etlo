import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { resolveTheme, windowColor, type Theme } from '@etlo/theme'
import {
  drawnThemes,
  themeChoicesFrom,
  type ThemeChoices,
  type UnreadableTheme,
} from '../shared/theme-choices'

const MIRROR = 'appearance.json'
const OLDEST_MIRROR = 'theme.json'

function heldIn(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

export function readOldChoices(folder: string): ThemeChoices | undefined {
  const mirror = join(folder, MIRROR)
  if (existsSync(mirror)) return themeChoicesFrom(heldIn(mirror))
  const oldest = join(folder, OLDEST_MIRROR)
  if (!existsSync(oldest)) return undefined
  const held = heldIn(oldest)
  const appearance =
    typeof held === 'object' && held !== null ? (held as { theme?: unknown }).theme : undefined
  return themeChoicesFrom({ appearance })
}

export function removeOldChoices(folder: string) {
  for (const name of [MIRROR, OLDEST_MIRROR]) rmSync(join(folder, name), { force: true })
}

export function windowBackground(
  choices: ThemeChoices,
  themes: readonly Theme[],
  dark: boolean,
  unreadable: readonly UnreadableTheme[] = [],
): string {
  const appearance = dark ? 'dark' : 'light'
  return windowColor(resolveTheme(drawnThemes(choices, themes, unreadable)[appearance], appearance))
}

export function appWindowAppearance(frameColor: string, platform: NodeJS.Platform = process.platform) {
  if (platform === 'darwin') {
    return {
      backgroundColor: '#00000000',
      vibrancy: 'sidebar' as const,
      visualEffectState: 'followWindow' as const,
    }
  }
  return { backgroundColor: frameColor }
}

export function paintAppWindows(
  color: string,
  appWindows: Iterable<{ setBackgroundColor(color: string): void }>,
  remotes: { setBackground(color: string): void; repaint(): void },
  appWindowColor = color,
) {
  for (const window of appWindows) window.setBackgroundColor(appWindowColor)
  remotes.setBackground(color)
  remotes.repaint()
}

export interface ThemeMenuItem {
  label: string
  choices: ThemeChoices
}

export function themeMenu(choices: ThemeChoices): [ThemeMenuItem, ThemeMenuItem] {
  return [
    {
      label: choices.themeCss ? 'Turn Off Theme CSS' : 'Turn On Theme CSS',
      choices: { ...choices, themeCss: !choices.themeCss },
    },
    { label: 'Use the Stock Look', choices: { ...choices, light: undefined, dark: undefined } },
  ]
}
