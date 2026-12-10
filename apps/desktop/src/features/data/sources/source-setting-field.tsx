import type { ChangeEvent } from 'react'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { Field, FieldContent, FieldDescription, FieldLabel } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { Textarea } from '~/components/ui/textarea'
import { booleanValue } from '~/features/connectors/boolean-setting'
import { ChoiceSelect } from '~/features/connectors/choice-select'
import {
  CredentialIcon,
  OptionalBadge,
  ProblemNote,
  SecretNote,
  type CredentialStanding,
} from '~/features/connectors/field-status'
import { PickerField } from '~/features/connectors/option-picker'
import type { ConfigField } from '~/features/connectors/setup-progress'
import { StructuredListField } from '~/features/connectors/structured-list-field'
import type { useFieldOptions } from '~/features/connectors/use-field-options'
import { served } from '~/lib/auth'
import { inputType } from '~/lib/connector-display'
import { desktop } from '~/lib/desktop'
import { DatabaseTables } from '../database/database-tables'
import {
  chosenOption,
  offeredChoices,
  replicationWanted,
  selectionAt,
  settingAt,
  structuredListAt,
  type ShownForm,
  type SourceFormEvent,
} from './source-form-reducer'
import type { useSourceTables } from './use-source-tables'

export interface SourceFieldContext {
  form: ShownForm['form']
  options: ReturnType<typeof useFieldOptions>
  tables: ReturnType<typeof useSourceTables>
  dispatch: (event: SourceFormEvent) => void
}

function TextControl({
  field,
  value,
  standing,
  onChange,
}: {
  field: ConfigField
  value: string
  standing: CredentialStanding
  onChange: (value: string) => void
}) {
  const shared = {
    id: `config-${field.key}`,
    spellCheck: false,
    required: field.required,
    value,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(event.target.value),
  }
  if (field.type === 'list') {
    const placeholder = field.placeholder ? `${field.placeholder}\n…` : 'One per line'
    return <Textarea {...shared} placeholder={placeholder} />
  }
  if (field.type === 'secret') {
    return (
      <InputGroup>
        <InputGroupInput
          {...shared}
          type={inputType(field)}
          placeholder={field.placeholder}
          aria-invalid={standing.problem !== undefined || undefined}
        />
        <InputGroupAddon align="inline-end">
          <CredentialIcon {...standing} />
        </InputGroupAddon>
      </InputGroup>
    )
  }
  return <Input {...shared} type={inputType(field)} placeholder={field.placeholder} />
}

function InputFieldNotes({ field, standing }: { field: ConfigField; standing: CredentialStanding }) {
  return (
    <>
      {field.description && <FieldDescription>{field.description}</FieldDescription>}
      {field.type === 'path' && served && (
        <FieldDescription>
          Copy the file into the workspace's uploads folder on the engine's machine and enter its name here.
        </FieldDescription>
      )}
      {field.type === 'list' && !field.description && <FieldDescription>One per line.</FieldDescription>}
      {field.type === 'secret' && <SecretNote {...standing} />}
      {field.type !== 'secret' && standing.problem && <ProblemNote problem={standing.problem} />}
    </>
  )
}

function InputSettingField({
  field,
  form,
  options,
  setSetting,
}: {
  field: ConfigField
  form: ShownForm['form']
  options: ReturnType<typeof useFieldOptions>
  setSetting: (key: string, value: string) => void
}) {
  const account = options.account.field === field.key ? options.account.account : undefined
  const standing: CredentialStanding = {
    checking: options.checking.has(field.key),
    account,
    problem: options.problemAt(field.key),
  }
  return (
    <Field>
      <FieldLabel htmlFor={`config-${field.key}`}>
        {field.label}
        {!field.required && <OptionalBadge />}
      </FieldLabel>
      <div className="flex gap-2">
        <TextControl
          field={field}
          value={settingAt(form, field.key)}
          standing={standing}
          onChange={(value) => setSetting(field.key, value)}
        />
        {field.type === 'path' && desktop && (
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              void desktop?.chooseFile().then((path) => {
                if (path) setSetting(field.key, path)
              })
            }
          >
            Browse…
          </Button>
        )}
      </div>
      <InputFieldNotes field={field} standing={standing} />
    </Field>
  )
}

export function TablesSettingField({
  field,
  labelled = true,
  form,
  tables,
  dispatch,
}: {
  field: ConfigField
  labelled?: boolean
  form: ShownForm['form']
  tables: ReturnType<typeof useSourceTables>
  dispatch: (event: SourceFormEvent) => void
}) {
  return (
    <Field>
      {labelled && <FieldLabel>{field.label}</FieldLabel>}
      <DatabaseTables
        load={tables}
        picked={form.tables}
        cursors={form.cursors}
        changes={replicationWanted(form) ? 'by replication' : 'by query'}
        snapshotDays={form.snapshotDays}
        onChange={(picked) => dispatch({ type: 'tables-picked', tables: picked })}
        onCursorChange={(table, cursor) => dispatch({ type: 'cursor-picked', table, cursor })}
        onSnapshotDaysChange={(table, days) => dispatch({ type: 'snapshot-days-picked', table, days })}
        onConfirmHosts={(confirmed) => dispatch({ type: 'picker-hosts-confirmed', hosts: confirmed })}
      />
    </Field>
  )
}

export function SourceSettingField({ field, context }: { field: ConfigField; context: SourceFieldContext }) {
  const { form, options, tables, dispatch } = context
  const setSetting = (key: string, value: string) => dispatch({ type: 'setting-changed', key, value })

  if (field.type === 'tables') {
    return <TablesSettingField field={field} form={form} tables={tables} dispatch={dispatch} />
  }
  if (field.type === 'cursors' || field.type === 'snapshot-days') return null
  if (field.type === 'structured_list') {
    return (
      <StructuredListField
        field={field}
        labelled
        entries={structuredListAt(form, field.key)}
        options={options}
        onAdd={() => dispatch({ type: 'structured-item-added', field })}
        onRemove={(index) => dispatch({ type: 'structured-item-removed', key: field.key, index })}
        onChange={(index, subKey, value) =>
          dispatch({ type: 'structured-value-changed', key: field.key, index, subKey, value })
        }
        onConfirmHosts={(confirmed) => dispatch({ type: 'picker-hosts-confirmed', hosts: confirmed })}
      />
    )
  }
  if (field.options) {
    return (
      <PickerField
        field={field}
        options={options}
        labelled
        selection={selectionAt(form, field.key)}
        onSelect={(selection) => dispatch({ type: 'option-picked', key: field.key, selection })}
        choice={settingAt(form, field.key)}
        onChoose={(value) => setSetting(field.key, value)}
        onConfirmHosts={(confirmed) => dispatch({ type: 'picker-hosts-confirmed', hosts: confirmed })}
      />
    )
  }
  if (field.type === 'boolean') {
    const id = `config-${field.key}`
    return (
      <Field orientation="horizontal">
        <Checkbox
          id={id}
          checked={booleanValue(field, form.settings[field.key])}
          onCheckedChange={(checked) => setSetting(field.key, String(checked))}
        />
        <FieldContent>
          <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
          {field.description && <FieldDescription>{field.description}</FieldDescription>}
        </FieldContent>
      </Field>
    )
  }
  if (field.type === 'choice') {
    return (
      <Field>
        <FieldLabel>{field.label}</FieldLabel>
        <ChoiceSelect
          field={field}
          offered={offeredChoices(form, field)}
          chosen={chosenOption(form, field)}
          labelled
          onChoose={(value) => setSetting(field.key, value)}
        />
        {field.description && <FieldDescription>{field.description}</FieldDescription>}
      </Field>
    )
  }
  return <InputSettingField field={field} form={form} options={options} setSetting={setSetting} />
}
