import type { ReactNode } from 'react'
import { Button } from '~/components/ui/button'
import { ChipGroup, type ChipOption } from '~/components/ui/chip-group'
import { Input } from '~/components/ui/input'
import type { ApplyOptions } from '~/features/dashboard-editor/draft/draft'
import {
  takesUnit,
  withFormat,
  type NumberOptions,
} from '~/features/dashboard-editor/settings/number-options'
import { SettingRow, SettingsField } from '~/features/dashboard-editor/settings/settings-section'
import type { ValueFormat } from '~/lib/engine'

export interface NumberControlsProps {
  value: NumberOptions
  inherited?: NumberOptions
  defaultFormat?: ValueFormat
  onChange: (next: NumberOptions, options?: ApplyOptions) => void
  mergeKey: string
}

const MAX_UNIT = 16
const MAX_DECIMALS = 4

const FORMATS: ChipOption<ValueFormat>[] = [
  { value: 'number', label: '1,234', tooltip: 'Number' },
  { value: 'currency', label: '$1,234', tooltip: 'Currency' },
  { value: 'percent', label: '12%', tooltip: 'Percent' },
]

type Decimals = 'auto' | `${number}`

type Compact = 'auto' | 'short' | 'full'

const COMPACT: ChipOption<Compact>[] = [
  { value: 'auto', label: 'Auto', tooltip: 'Short where it doesn’t fit' },
  { value: 'short', label: '29.5M', tooltip: 'Always short' },
  { value: 'full', label: '29,453,280', tooltip: 'Always in full' },
]

const SHORT_DECIMALS = 1

function decimalOptions(current: number | undefined, auto: boolean, short: boolean): ChipOption<Decimals>[] {
  const most = short ? SHORT_DECIMALS : 2
  const counts = Array.from({ length: most + 1 }, (_, count) => count)
  if (current !== undefined && current > most && current <= MAX_DECIMALS) counts.push(current)
  const chips = counts.map((count) => {
    const named = count === 0 ? 'Whole numbers' : count === 1 ? '1 decimal' : `${count} decimals`
    return {
      value: `${count}` as const,
      label: count === 0 ? '0' : `0.${'0'.repeat(count)}`,
      tooltip: short && count > most ? `${named}; the short form prints ${SHORT_DECIMALS}` : named,
    }
  })
  return auto ? [{ value: 'auto', label: 'Auto' }, ...chips] : chips
}

const compactOf = (compact: boolean | undefined): Compact =>
  compact === undefined ? 'auto' : compact ? 'short' : 'full'

export function NumberControls({
  value,
  inherited,
  defaultFormat = 'number',
  onChange,
  mergeKey,
}: NumberControlsProps) {
  const shown: NumberOptions = {
    format: value.format ?? inherited?.format ?? defaultFormat,
    decimals: value.decimals ?? inherited?.decimals,
    compact: value.compact ?? inherited?.compact,
    unit: value.unit ?? inherited?.unit,
  }
  const own = (field: keyof NumberOptions) => inherited !== undefined && value[field] !== undefined
  const write = (patch: NumberOptions, options?: ApplyOptions) => onChange({ ...value, ...patch }, options)
  const reset = (field: keyof NumberOptions) => write({ [field]: undefined })
  const decimalsAuto = inherited?.decimals === undefined
  const compactAuto = inherited?.compact === undefined

  return (
    <div className="flex flex-col gap-4">
      <Option
        label="Format"
        own={own('format')}
        inherits={inherited !== undefined}
        onReset={() => reset('format')}
      >
        <ChipGroup
          fill
          aria-label="Format"
          value={shown.format}
          options={FORMATS}
          onValueChange={(format) => onChange(withFormat(value, format))}
        />
      </Option>
      <Option
        label="Decimals"
        own={own('decimals')}
        inherits={inherited !== undefined}
        onReset={() => reset('decimals')}
      >
        <ChipGroup
          fill
          aria-label="Decimals"
          value={shown.decimals === undefined ? 'auto' : `${shown.decimals}`}
          options={decimalOptions(shown.decimals, decimalsAuto, shown.compact === true)}
          onValueChange={(next) => write({ decimals: next === 'auto' ? undefined : Number(next) })}
        />
      </Option>
      <Option
        label="Large numbers"
        own={own('compact')}
        inherits={inherited !== undefined}
        onReset={() => reset('compact')}
      >
        <ChipGroup
          fill
          aria-label="Large numbers"
          value={compactOf(shown.compact)}
          options={compactAuto ? COMPACT : COMPACT.slice(1)}
          onValueChange={(next) => write({ compact: next === 'auto' ? undefined : next === 'short' })}
        />
      </Option>
      {takesUnit(shown.format) && (
        <SettingRow label="Unit" description="A word after the number, e.g. deals or ms.">
          {own('unit') && <ResetButton label="Unit" onReset={() => reset('unit')} />}
          <Input
            aria-label="Unit"
            className="w-28"
            placeholder={inherited?.unit ?? 'None'}
            maxLength={MAX_UNIT}
            value={value.unit ?? ''}
            onChange={(event) => {
              const unit = event.target.value
              write({ unit: unit.trim() ? unit : undefined }, { merge: `${mergeKey}.unit` })
            }}
          />
        </SettingRow>
      )}
    </div>
  )
}

function Option({
  label,
  own,
  inherits,
  onReset,
  children,
}: {
  label: string
  own: boolean
  inherits: boolean
  onReset: () => void
  children: ReactNode
}) {
  if (!inherits) return <SettingsField label={label}>{children}</SettingsField>
  return (
    <SettingsField
      label={label}
      action={
        own ? (
          <ResetButton label={label} onReset={onReset} />
        ) : (
          <span className="text-muted-foreground text-xs">As the widget</span>
        )
      }
    >
      {children}
    </SettingsField>
  )
}

function ResetButton({ label, onReset }: { label: string; onReset: () => void }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={`Use the widget’s ${label.toLowerCase()}`}
      tooltip={`Use the widget’s ${label.toLowerCase()}`}
      className="-mr-2"
      onClick={onReset}
    >
      Reset
    </Button>
  )
}
