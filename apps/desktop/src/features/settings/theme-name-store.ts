import { createStore } from '~/lib/store'

export const canRenameTheme = (name: string) => name.trim() !== ''

export function createThemeNameField(initial: string) {
  return createStore(initial, (read, publish) => ({
    edit: (name: string) => publish(name),
    submit: (onRename: (name: string) => void) => {
      const trimmed = read().trim()
      if (!trimmed) return
      onRename(trimmed)
    },
  }))
}
