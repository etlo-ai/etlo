import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { SettingsGroup, SettingsRow, SettingsValue } from '~/features/settings/settings-row'
import { formatDate, formatValue } from '~/lib/format'
import {
  FORMATTING_LOCALES,
  TIME_FORMAT_OPTIONS,
  formattingStore,
  systemLocale,
  useFormatting,
  type TimeFormat,
} from '~/lib/formatting'
import { useProjectCurrency } from '~/lib/project'

const PREVIEW_DATE = '2026-12-08T14:30:00Z'

function localeItems(current: string) {
  const sys = systemLocale()
  const base = [{ value: 'system', label: `System (${sys})` }, ...FORMATTING_LOCALES]
  if (base.some((item) => item.value === current)) return base
  return [...base, { value: current, label: current }]
}

export function FormattingSection() {
  const prefs = useFormatting()
  const currency = useProjectCurrency()
  const items = localeItems(prefs.locale)
  const preview = [
    formatValue(1234.56),
    formatValue(1234, { format: 'currency', currency }),
    formatDate(PREVIEW_DATE, true),
  ].join(' · ')

  return (
    <SettingsGroup title="Formatting" note="How numbers, dates and times display on this device.">
      <SettingsRow title="Number & date locale" description="Separators, currency symbols and date order.">
        <Select
          items={items}
          value={prefs.locale}
          onValueChange={(value) => {
            if (value) formattingStore.setLocale(value)
          }}
        >
          <SelectTrigger aria-label="Number and date locale" className="w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow title="Time format" description="24-hour or 12-hour clock.">
        <Select
          items={[...TIME_FORMAT_OPTIONS]}
          value={prefs.timeFormat}
          onValueChange={(value) => {
            if (value) formattingStore.setTimeFormat(value as TimeFormat)
          }}
        >
          <SelectTrigger aria-label="Time format" className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TIME_FORMAT_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow title="Preview" description="Number, currency and timestamp.">
        <SettingsValue>{preview}</SettingsValue>
      </SettingsRow>
    </SettingsGroup>
  )
}
