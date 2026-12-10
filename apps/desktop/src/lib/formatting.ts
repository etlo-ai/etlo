import { useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'
import { readStored, writeStored } from '~/lib/storage'

export type TimeFormat = 'auto' | '24h' | '12h'

const LOCALE_STORAGE_KEY = 'etlo.formatting.locale'
const TIME_FORMAT_STORAGE_KEY = 'etlo.formatting.timeFormat'

export const FORMATTING_LOCALES: readonly { value: string; label: string }[] = [
  { value: 'en-US', label: 'English (US) · 1,234.56' },
  { value: 'en-GB', label: 'English (UK) · 1,234.56' },
  { value: 'en-CA', label: 'English (CA) · 1,234.56' },
  { value: 'en-AU', label: 'English (AU) · 1,234.56' },
  { value: 'da-DK', label: 'Danish · 1.234,56' },
  { value: 'de-DE', label: 'German (DE) · 1.234,56' },
  { value: 'de-CH', label: 'German (CH) · 1’234.56' },
  { value: 'fr-FR', label: 'French · 1 234,56' },
  { value: 'es-ES', label: 'Spanish · 1.234,56' },
  { value: 'nl-NL', label: 'Dutch · 1.234,56' },
  { value: 'sv-SE', label: 'Swedish · 1 234,56' },
  { value: 'nb-NO', label: 'Norwegian · 1 234,56' },
  { value: 'it-IT', label: 'Italian · 1.234,56' },
  { value: 'pt-BR', label: 'Portuguese (BR) · 1.234,56' },
  { value: 'pl-PL', label: 'Polish · 1 234,56' },
  { value: 'ja-JP', label: 'Japanese · 1,234.56' },
  { value: 'ko-KR', label: 'Korean · 1,234.56' },
  { value: 'zh-CN', label: 'Chinese · 1,234.56' },
]

export const TIME_FORMAT_OPTIONS: readonly { value: TimeFormat; label: string }[] = [
  { value: 'auto', label: 'Auto (from locale)' },
  { value: '24h', label: '24-hour (14:30)' },
  { value: '12h', label: '12-hour (2:30 PM)' },
]

export interface FormattingPreferences {
  locale: string
  timeFormat: TimeFormat
  defaultCurrency: string
}

export function systemLocale(): string {
  if (typeof window === 'undefined') return 'en-US'
  const candidate = window.navigator?.language?.trim()
  if (!candidate) return 'en-US'
  try {
    return Intl.getCanonicalLocales(candidate)[0] ?? 'en-US'
  } catch {
    return 'en-US'
  }
}

function isValidLocaleChoice(value: string | null): value is string {
  if (!value) return false
  if (value === 'system') return true
  try {
    return Intl.getCanonicalLocales(value).length > 0
  } catch {
    return false
  }
}

function readInitialLocale(): string {
  const stored = readStored(LOCALE_STORAGE_KEY)
  return isValidLocaleChoice(stored) ? stored : 'system'
}

function readInitialTimeFormat(): TimeFormat {
  const stored = readStored(TIME_FORMAT_STORAGE_KEY)
  return stored === '24h' || stored === '12h' || stored === 'auto' ? stored : 'auto'
}

const initialFormatting: FormattingPreferences = {
  locale: readInitialLocale(),
  timeFormat: readInitialTimeFormat(),
  defaultCurrency: 'USD',
}

export const formattingStore = createStore(initialFormatting, (read, publish) => ({
  setLocale: (locale: string) => {
    if (!isValidLocaleChoice(locale)) return
    writeStored(LOCALE_STORAGE_KEY, locale)
    publish({ ...read(), locale })
  },
  setTimeFormat: (timeFormat: TimeFormat) => {
    writeStored(TIME_FORMAT_STORAGE_KEY, timeFormat)
    publish({ ...read(), timeFormat })
  },
  setDefaultCurrency: (defaultCurrency: string) => {
    const current = read()
    if (current.defaultCurrency === defaultCurrency) return
    publish({ ...current, defaultCurrency })
  },
  resetForTest: () => {
    publish({ locale: 'system', timeFormat: 'auto', defaultCurrency: 'USD' })
  },
}))

export function activeLocale(): string {
  const { locale } = formattingStore.getSnapshot()
  return locale === 'system' ? systemLocale() : locale
}

export function activeHourCycle(): 'h12' | 'h23' | undefined {
  const { timeFormat } = formattingStore.getSnapshot()
  if (timeFormat === '24h') return 'h23'
  if (timeFormat === '12h') return 'h12'
  return undefined
}

export function activeDefaultCurrency(): string {
  return formattingStore.getSnapshot().defaultCurrency
}

export function useFormatting() {
  return useStore(formattingStore)
}
