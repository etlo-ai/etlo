import { SectionTitle } from '~/components/section'
import type { ComponentProps, ReactNode } from 'react'
import { XIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { FieldDescription, FieldLabel } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { createTypedTextStore, textShown } from '~/features/dashboard-editor/settings/typed-text-store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { cn } from '~/lib/cn'

export function PanelHeader({
  eyebrow,
  children,
  onClose,
}: {
  eyebrow: ReactNode
  children?: ReactNode
  onClose?: () => void
}) {
  return (
    <div className="flex items-start gap-3 px-6 pt-6 pb-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="text-muted-foreground flex items-center gap-1.5 text-xs [&_svg]:size-3.5">
          {eyebrow}
        </div>
        {children}
      </div>
      {onClose && (
        <Button
          variant="ghost"
          size="icon"
          aria-label="Close"
          tooltip="Close"
          onClick={onClose}
          className="-mt-1 -mr-2"
        >
          <XIcon />
        </Button>
      )}
    </div>
  )
}

const HEADING_INPUT_TONE = {
  title: 'text-sm font-medium',
  meta: 'text-muted-foreground text-xs',
}

export function HeadingInput({
  value,
  onChange,
  'aria-label': label,
  placeholder,
  tone = 'title',
  maxLength,
}: {
  value: string
  onChange: (value: string) => void
  'aria-label': string
  placeholder?: string
  tone?: keyof typeof HEADING_INPUT_TONE
  maxLength?: number
}) {
  return (
    <input
      aria-label={label}
      value={value}
      placeholder={placeholder}
      maxLength={maxLength}
      onChange={(event) => onChange(event.target.value)}
      className={cn(
        'placeholder:text-faint-foreground hover:border-input-hover focus:border-input-focus -mx-1.5 rounded-md border border-transparent px-1.5 py-0.5 transition-colors outline-none',
        HEADING_INPUT_TONE[tone],
      )}
    />
  )
}

export function SettingsSections({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('divide-divider flex flex-col divide-y', className)}>{children}</div>
}

export function SettingsSection({
  title,
  description,
  action,
  className,
  children,
}: {
  title: string
  description?: string
  action?: ReactNode
  className?: string
  children: ReactNode
}) {
  return (
    <section aria-label={title} className={cn('flex flex-col gap-4 px-6 py-6', className)}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-col gap-1">
          <SectionTitle level={3}>{title}</SectionTitle>
          {description && <p className="text-muted-foreground text-xs leading-relaxed">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

export function SettingRow({
  label,
  description,
  htmlFor,
  children,
}: {
  label: ReactNode
  description?: ReactNode
  htmlFor?: string
  children: ReactNode
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <FieldLabel htmlFor={htmlFor}>{label}</FieldLabel>
        {description && <FieldDescription>{description}</FieldDescription>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}

export function SettingsField({
  label,
  action,
  children,
}: {
  label: ReactNode
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-2">
      <div
        className={cn('flex items-center justify-between gap-2', action === undefined ? 'min-h-5' : 'h-6')}
      >
        <FieldLabel>{label}</FieldLabel>
        {action}
      </div>
      {children}
    </div>
  )
}

interface NumberInputProps extends Omit<
  ComponentProps<typeof Input>,
  'value' | 'onChange' | 'onValueChange' | 'type'
> {
  value: number | undefined
  onValueChange: (value: number | undefined) => void
}

export function useTypedText(value: string, valueText: string) {
  const store = useLocalStore(createTypedTextStore)
  const typed = useStore(store)
  const text = textShown(typed, value, valueText)
  const typeText = (entered: string, readsAs: string | undefined) => store.type(entered, readsAs, value)
  const clearText = () => store.clear()
  return [text, typeText, clearText] as const
}

const numberText = (value: number | undefined) => (value === undefined ? '' : String(value))

export function NumberInput({ value, onValueChange, ...props }: NumberInputProps) {
  const [text, typeText] = useTypedText(numberText(value), numberText(value))
  return (
    <Input
      {...props}
      inputMode="decimal"
      value={text}
      onChange={(event) => {
        const typed = event.target.value
        const number = typed.trim() === '' ? undefined : Number(typed)
        const isNumber = number === undefined || Number.isFinite(number)
        typeText(typed, isNumber ? numberText(number) : undefined)
        if (isNumber) onValueChange(number)
      }}
    />
  )
}
