import { PlusIcon } from 'lucide-react'
import { GroupLabel } from '~/components/group-label'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { Textarea } from '~/components/ui/textarea'
import { OptionalBadge } from './field-status'
import { PickerField } from './option-picker'
import type { ConfigField } from './setup-progress'
import type {
  StructuredListDraftValue,
  StructuredListEntryDraft,
  StructuredListSubField,
} from './structured-list-setting'
import type { FieldOptions } from './use-field-options'

interface StructuredListFieldProps {
  field: ConfigField
  labelled?: boolean
  entries: readonly StructuredListEntryDraft[]
  options: FieldOptions
  onAdd: () => void
  onRemove: (index: number) => void
  onChange: (index: number, subKey: string, value: StructuredListDraftValue) => void
  onConfirmHosts: (hosts: string[]) => void
}

interface SubControlProps {
  inputId: string
  sub: StructuredListSubField
  value: StructuredListDraftValue | undefined
  onChange: (value: StructuredListDraftValue) => void
}

function BooleanSubField({ inputId, sub, value, onChange }: SubControlProps) {
  return (
    <Field orientation="horizontal">
      <Checkbox
        id={inputId}
        checked={Boolean(value ?? sub.default ?? false)}
        onCheckedChange={(checked) => onChange(Boolean(checked))}
      />
      <FieldContent>
        <FieldLabel htmlFor={inputId}>{sub.label}</FieldLabel>
        {sub.description && <FieldDescription>{sub.description}</FieldDescription>}
      </FieldContent>
    </Field>
  )
}

function ListSubField({ inputId, sub, value, onChange }: SubControlProps) {
  return (
    <Field>
      <FieldLabel htmlFor={inputId}>
        {sub.label}
        {!sub.required && <OptionalBadge />}
      </FieldLabel>
      <Textarea
        id={inputId}
        spellCheck={false}
        required={sub.required}
        placeholder={sub.placeholder ? `${sub.placeholder}\n…` : 'One per line'}
        value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value)}
      />
      <FieldDescription>{sub.description ?? 'One per line.'}</FieldDescription>
    </Field>
  )
}

function TextSubField({ inputId, sub, value, onChange }: SubControlProps) {
  return (
    <Field>
      <FieldLabel htmlFor={inputId}>
        {sub.label}
        {!sub.required && <OptionalBadge />}
      </FieldLabel>
      <Input
        id={inputId}
        type={sub.type === 'number' ? 'number' : 'text'}
        spellCheck={false}
        required={sub.required}
        placeholder={sub.placeholder}
        value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value)}
      />
      {sub.description && <FieldDescription>{sub.description}</FieldDescription>}
    </Field>
  )
}

function SubFieldControl({
  parentKey,
  index,
  sub,
  value,
  options,
  onChange,
  onConfirmHosts,
}: {
  parentKey: string
  index: number
  sub: StructuredListSubField
  value: StructuredListDraftValue | undefined
  options: FieldOptions
  onChange: (value: StructuredListDraftValue) => void
  onConfirmHosts: (hosts: string[]) => void
}) {
  const inputId = `config-${parentKey}-${index}-${sub.key}`
  if (sub.options) {
    return (
      <PickerField
        field={sub}
        optionKey={`${parentKey}.${sub.key}`}
        inputId={inputId}
        allowAll={false}
        options={options}
        labelled
        selection={Array.isArray(value) ? value : []}
        onSelect={(selection) => onChange(Array.isArray(selection) ? selection : [])}
        choice={typeof value === 'string' ? value : ''}
        onChoose={(chosen) => onChange(chosen)}
        onConfirmHosts={onConfirmHosts}
      />
    )
  }
  if (sub.type === 'boolean') {
    return <BooleanSubField inputId={inputId} sub={sub} value={value} onChange={onChange} />
  }
  if (sub.type === 'list') {
    return <ListSubField inputId={inputId} sub={sub} value={value} onChange={onChange} />
  }
  return <TextSubField inputId={inputId} sub={sub} value={value} onChange={onChange} />
}

export function StructuredListField({
  field,
  labelled = false,
  entries,
  options,
  onAdd,
  onRemove,
  onChange,
  onConfirmHosts,
}: StructuredListFieldProps) {
  const itemLabel = field.itemLabel ?? 'item'
  const subFields = field.fields ?? []
  const body = (
    <div className="flex flex-col gap-3">
      {entries.map((entry, index) => (
        <div key={index} className="border-border overflow-hidden rounded-lg border">
          <div className="border-divider bg-subtle flex items-center justify-between gap-2 border-b px-3 py-2">
            <GroupLabel>
              {itemLabel} {index + 1}
            </GroupLabel>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove ${itemLabel} ${index + 1}`}
              onClick={() => onRemove(index)}
            >
              Remove
            </Button>
          </div>
          <FieldGroup className="p-3">
            {subFields.map((sub) => (
              <SubFieldControl
                key={sub.key}
                parentKey={field.key}
                index={index}
                sub={sub}
                value={entry[sub.key]}
                options={options}
                onChange={(value) => onChange(index, sub.key, value)}
                onConfirmHosts={onConfirmHosts}
              />
            ))}
          </FieldGroup>
        </div>
      ))}
      <Button type="button" variant="outline" className="self-start" onClick={onAdd}>
        <PlusIcon data-icon="inline-start" />
        Add {itemLabel}
      </Button>
    </div>
  )
  if (!labelled) return body
  return (
    <Field>
      <FieldLabel>
        {field.label}
        {!field.required && <OptionalBadge />}
      </FieldLabel>
      {field.description && <FieldDescription>{field.description}</FieldDescription>}
      {body}
    </Field>
  )
}
