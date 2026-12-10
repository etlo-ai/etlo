import { useEffect, useSyncExternalStore } from 'react'
import { STOCK_RADIUS, type ThemeAppearance } from '@etlo/theme'
import { MonitorIcon, MoonIcon, SunIcon } from 'lucide-react'
import { toast } from '~/components/ui/toast'
import { drawsDark, type Appearance, type AppearanceStorage } from '~shared/appearance'
import { desktop } from '~/lib/desktop'
import type { ThemesInUse } from '~/lib/engine'
import { fontInstalled } from '~/lib/installed-font'
import { readStored, writeStored } from '~/lib/storage'
import { backdropDrawing, keepPaint, themePaint, type BackdropDrawing } from '~/lib/theme'
import { drawThemeCss, drawnThemeCss } from '~/lib/theme-css'
import { beyondColors, watchTrustScreens } from '~/lib/trust-screens'
import {
  drawnThemes,
  previewedThemes,
  readThemeChoices,
  saveThemeChoices,
  themesOf,
  unreadableInUse,
  type PreviewedTheme,
  type ThemeChoices,
  type ThemesState,
} from '~shared/theme-choices'

export const APPEARANCE_OPTIONS = [
  { value: 'system', label: 'System', icon: MonitorIcon },
  { value: 'light', label: 'Light', icon: SunIcon },
  { value: 'dark', label: 'Dark', icon: MoonIcon },
] as const

const pageStorage: AppearanceStorage = { read: readStored, write: writeStored }
const systemDark = window.matchMedia('(prefers-color-scheme: dark)')
const systemMoreContrast = window.matchMedia('(prefers-contrast: more)')
const listeners = new Set<() => void>()

let kept: ThemesState = {
  themes: [],
  unreadable: [],
  choices: readThemeChoices(pageStorage),
  imageStamps: {},
}
let arrived = !desktop
let themes = themesOf(kept)
let toldUnreadable = '[]'
let previewed: PreviewedTheme | undefined
let previewFrame: number | undefined
let trustScreenShown = false
const images = new Map<string, { url: string | undefined; fresh: boolean }>()

function drawn(chosen: ThemeChoices) {
  return previewedThemes(drawnThemes(chosen, themes, kept.unreadable), previewed)
}

function paintOf(chosen: ThemeChoices) {
  const { light, dark } = drawn(chosen)
  return themePaint(light, dark, { installed: fontInstalled, moreContrast: systemMoreContrast.matches })
}

let paint = paintOf(kept.choices)
if (arrived) keepPaint(pageStorage, paint)

function dark() {
  if (previewed?.appearance) return previewed.appearance === 'dark'
  return drawsDark(kept.choices.appearance, systemDark.matches)
}

function apply() {
  if (!arrived) return
  const root = document.documentElement
  const appearance = dark() ? 'dark' : 'light'
  root.classList.toggle('dark', appearance === 'dark')
  for (const [name, value] of Object.entries(paint[appearance])) {
    root.style.setProperty(name, value)
  }
  const beyond = beyondColors(trustScreenShown)
  const backdrop = paint.backdrops[appearance]
  const image = backdrop?.image && imageOf(appearance, backdrop.image)
  drawBackdrop(backdropDrawing(backdrop, image, beyond))
  const where = { localPage: desktop !== undefined, switchedOn: kept.choices.themeCss, beyond }
  drawThemeCss(document, drawnThemeCss(drawn(kept.choices)[appearance], where))
}

function imageOf(appearance: ThemeAppearance, name: string): string | undefined {
  const theme = drawn(kept.choices)[appearance]
  if (previewed?.theme === theme && previewed.images?.[name]) return previewed.images[name]
  const key = `${theme.id}/${appearance}/${name}`
  const held = images.get(key)
  if (held?.fresh || !desktop) return held?.url
  images.set(key, { url: held?.url, fresh: true })
  desktop.themes.image(theme.id, appearance).then(
    (url) => {
      images.set(key, { url: url ?? undefined, fresh: true })
      apply()
    },
    (error: unknown) => {
      images.set(key, { url: undefined, fresh: true })
      // oxlint-disable-next-line no-console -- surfaces a rejected theme backdrop load to DevTools without breaking appearance
      console.error(`Couldn't draw the backdrop of ${theme.name}:`, error)
      apply()
    },
  )
  return held?.url
}

function backdropLayer(): HTMLElement {
  const held = document.querySelector<HTMLElement>('[data-slot="backdrop"]')
  if (held) return held
  const layer = document.createElement('div')
  layer.dataset.slot = 'backdrop'
  layer.setAttribute('aria-hidden', 'true')
  document.body.prepend(layer)
  return layer
}

function drawBackdrop(drawing: BackdropDrawing | undefined) {
  const root = document.documentElement
  const held = document.querySelector<HTMLElement>('[data-slot="backdrop"]')
  if (!drawing) {
    root.removeAttribute('data-backdrop')
    if (held) held.hidden = true
    return
  }
  const layer = held ?? backdropLayer()
  layer.hidden = false
  layer.style.backgroundImage = drawing.picture
  layer.style.setProperty('--backdrop-blur', `${drawing.blurPx}px`)
  for (const [name, value] of Object.entries(drawing.glass)) root.style.setProperty(name, value)
  root.setAttribute('data-backdrop', '')
}

function followSystem() {
  apply()
  for (const listener of listeners) listener()
}

function repaint() {
  paint = paintOf(kept.choices)
  if (arrived && !previewed) keepPaint(pageStorage, paint)
  apply()
  for (const listener of listeners) listener()
}

function choose(next: ThemeChoices) {
  kept = { ...kept, choices: next }
  saveThemeChoices(pageStorage, next)
  desktop?.themes.setChoices(next)
  repaint()
}

function tellUnreadable(state: ThemesState) {
  const inUse = unreadableInUse(state)
  const told = JSON.stringify(inUse)
  if (told === toldUnreadable) return
  toldUnreadable = told
  const [first] = inUse
  if (!first) return
  toast({
    type: 'error',
    title: `Your theme “${first.theme.folder}” can't be read, so the app is drawn in the stock look`,
    description: `${first.theme.problems.map((problem) => problem.message).join(' ')} It is listed in Settings > Appearance, where you can delete it or pick another theme.`,
  })
}

function receive(state: ThemesState) {
  kept = state
  for (const held of images.values()) held.fresh = false
  arrived = true
  themes = themesOf(state)
  saveThemeChoices(pageStorage, state.choices)
  repaint()
  tellUnreadable(state)
}

export function previewTheme(next: PreviewedTheme | undefined) {
  previewed = next
  previewFrame ??= requestAnimationFrame(() => {
    previewFrame = undefined
    repaint()
  })
}

export function chooseThemes(picked: Pick<ThemeChoices, 'light' | 'dark'>) {
  choose({ ...kept.choices, ...picked })
}

export function themesForAgent(): ThemesInUse | undefined {
  if (!desktop || !arrived) return undefined
  return { appearance: dark() ? 'dark' : 'light', ...drawn(kept.choices) }
}

export function setThemeCss(on: boolean) {
  choose({ ...kept.choices, themeCss: on })
}

export function setAppearance(appearance: Appearance) {
  choose({ ...kept.choices, appearance })
}

export function setTheme(appearance: ThemeAppearance, id: string) {
  choose({ ...kept.choices, [appearance]: id })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useAppearance() {
  return useSyncExternalStore(subscribe, () => kept.choices.appearance)
}

export function useThemeChoices() {
  return useSyncExternalStore(subscribe, () => kept.choices)
}

export function useDrawnAppearance(): ThemeAppearance {
  return useSyncExternalStore(subscribe, () => (dark() ? 'dark' : 'light'))
}

export function useCornerRadius() {
  return useSyncExternalStore(
    subscribe,
    () => drawn(kept.choices)[dark() ? 'dark' : 'light'].radius ?? STOCK_RADIUS,
  )
}

export function useMoreContrast() {
  return useSyncExternalStore(subscribe, () => systemMoreContrast.matches)
}

export function useThemes() {
  return useSyncExternalStore(subscribe, () => themes)
}

export function useKeptThemes(): ThemesState | undefined {
  return useSyncExternalStore(subscribe, () => (desktop && arrived ? kept : undefined))
}

export function useApplyAppearance() {
  useEffect(() => {
    systemDark.addEventListener('change', followSystem)
    systemMoreContrast.addEventListener('change', repaint)
    const stop = desktop?.themes.onChanged(receive)
    void desktop?.themes.state().then(receive)
    const stopWatching = watchTrustScreens((shown) => {
      trustScreenShown = shown
      apply()
    })
    return () => {
      systemDark.removeEventListener('change', followSystem)
      systemMoreContrast.removeEventListener('change', repaint)
      stop?.()
      stopWatching()
    }
  }, [])
}
