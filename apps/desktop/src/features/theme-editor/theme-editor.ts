import { useSyncExternalStore } from 'react'
import type { Theme, ThemeAppearance } from '@etlo/theme'
import { desktop } from '~/lib/desktop'
import { drawnThemes } from '~shared/theme-choices'
import {
  previewTheme,
  setTheme,
  useDrawnAppearance,
  useKeptThemes,
  useThemeChoices,
  useThemes,
} from '~/lib/use-appearance'
import {
  CLOSED,
  previewOf,
  themeEditorReducer,
  type DrawnIds,
  type ExistingThemes,
  type ThemeEditorEvent,
  type ThemeEditorState,
} from './theme-editor-reducer'

let state: ThemeEditorState = CLOSED
const listeners = new Set<() => void>()

async function save(theme: Theme, picks: readonly ThemeAppearance[], images: Record<string, Uint8Array>) {
  if (!desktop) return
  try {
    const kept = await desktop.themes.save(theme, images)
    for (const appearance of picks) setTheme(appearance, kept.id)
    dispatchThemeEditor({ type: 'saved' })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    dispatchThemeEditor({ type: 'save-failed', message })
  }
}

export function dispatchThemeEditor(event: ThemeEditorEvent) {
  const before = state
  state = themeEditorReducer(state, event)
  if (state === before) return
  previewTheme(previewOf(state))
  if (state.status === 'saving' && before.status !== 'saving') {
    void save(state.saving, state.picks, state.images)
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useThemeEditor() {
  return useSyncExternalStore(subscribe, () => state)
}

export function useOpenThemeEditor() {
  const themes = useThemes()
  const kept = useKeptThemes()
  const appearance = useDrawnAppearance()
  const drawn = drawnThemes(useThemeChoices(), themes, kept?.unreadable)
  const drawnIds: DrawnIds = { light: drawn.light.id, dark: drawn.dark.id }
  const existing: ExistingThemes = {
    themes,
    folders: [
      ...(kept?.themes.map((theme) => theme.id) ?? []),
      ...(kept?.unreadable.map((theme) => theme.folder) ?? []),
    ],
  }
  return {
    edit: (theme: Theme) =>
      dispatchThemeEditor({ type: 'edit-asked', theme, appearance, drawn: drawnIds, existing }),
    create: () =>
      dispatchThemeEditor({
        type: 'new-asked',
        from: drawn[appearance],
        appearance,
        drawn: drawnIds,
        existing,
      }),
  }
}
