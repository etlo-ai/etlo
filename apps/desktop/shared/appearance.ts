export type Appearance = 'system' | 'light' | 'dark'

export interface AppearanceStorage {
  read(key: string): string | null
  write(key: string, value: string | null): void
}

export const DEFAULT_APPEARANCE: Appearance = 'dark'

const STORAGE_KEY = 'etlo:appearance'
const OLD_STORAGE_KEY = 'etlo:theme'

export function readAppearance(storage: AppearanceStorage): Appearance {
  const old = storage.read(OLD_STORAGE_KEY)
  if (old !== null) {
    storage.write(OLD_STORAGE_KEY, null)
    if (storage.read(STORAGE_KEY) === null) storage.write(STORAGE_KEY, old)
  }
  const saved = storage.read(STORAGE_KEY)
  return saved === 'system' || saved === 'light' || saved === 'dark' ? saved : DEFAULT_APPEARANCE
}

export function saveAppearance(storage: AppearanceStorage, appearance: Appearance) {
  storage.write(STORAGE_KEY, appearance === DEFAULT_APPEARANCE ? null : appearance)
}

export function drawsDark(appearance: Appearance, systemDark: boolean) {
  return appearance === 'dark' || (appearance === 'system' && systemDark)
}
