import { BUILT_IN_THEMES, type Theme, type ThemeAppearance } from '@etlo/theme'
import type { ThemeOffer } from '~/lib/engine'
import { drawnThemes, themesOf, type ThemesState } from '~shared/theme-choices'

type BackdropChanges = Extract<ThemeOffer, { proposed: true }>['backdropChanges']

const ID_LENGTH = 64
const NAME_LENGTH = 80

const APPEARANCES = ['light', 'dark'] as const

export interface KeepPlan {
  save: Theme
  choices: Record<ThemeAppearance, string | undefined>
}

export function keepPlan(theme: Theme, kept: ThemesState): KeepPlan {
  const drawn = drawnThemes(kept.choices, themesOf(kept), kept.unreadable)
  const own = kept.themes.find((candidate) => candidate.id === theme.id)
  const replacing = own !== undefined && APPEARANCES.some((appearance) => drawn[appearance].id === theme.id)
  const taken =
    own !== undefined || isBuiltIn(theme.id) || kept.unreadable.some((folder) => folder.folder === theme.id)
  const save = taken && !replacing ? copyOf(theme, kept) : theme
  const choices = {
    light: save.light ? save.id : (kept.choices.light ?? drawn.light.id),
    dark: save.dark ? save.id : (kept.choices.dark ?? drawn.dark.id),
  }
  return { save, choices }
}

function isBuiltIn(id: string) {
  return BUILT_IN_THEMES.some((theme) => theme.id === id)
}

function copyOf(theme: Theme, kept: ThemesState): Theme {
  const taken = new Set([
    ...themesOf(kept).map((candidate) => candidate.id),
    ...kept.unreadable.map((folder) => folder.folder),
  ])
  const copied = themesOf(kept).find((candidate) => candidate.id === theme.id)
  for (let copy = 1; ; copy++) {
    const suffix = copy === 1 ? 'copy' : `copy ${copy}`
    const slug = suffix.replace(' ', '-')
    const id = `${theme.id.slice(0, ID_LENGTH - slug.length - 1).replace(/-$/, '')}-${slug}`
    if (taken.has(id)) continue
    const named = copied?.name === theme.name
    const name = named
      ? `${theme.name.slice(0, NAME_LENGTH - suffix.length - 1).trimEnd()} ${suffix}`
      : theme.name
    return { ...theme, id, name }
  }
}

export function keptPictures(theme: Theme, kept: ThemesState, changes?: BackdropChanges): Theme {
  const drawn = drawnThemes(kept.choices, themesOf(kept), kept.unreadable)
  const own = themesOf(kept).find((candidate) => candidate.id === theme.id)
  if (!own || !APPEARANCES.some((appearance) => drawn[appearance].id === theme.id)) return theme
  let pictured = theme
  for (const appearance of APPEARANCES) {
    const variant = pictured[appearance]
    const change = changes?.[appearance]
    if (!variant || variant.backdrop || change?.kind === 'remove') continue
    const picture = own[appearance]?.backdrop
    if (picture?.image === undefined && picture?.scene === undefined) continue
    const backdrop =
      change?.kind === 'adjust'
        ? {
            ...picture,
            ...(change.blur === undefined ? {} : { blur: change.blur }),
            ...(change.tint === undefined ? {} : { tint: change.tint }),
          }
        : picture
    pictured = { ...pictured, [appearance]: { ...variant, backdrop } }
  }
  return pictured
}
