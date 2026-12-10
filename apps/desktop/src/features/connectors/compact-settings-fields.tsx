import { WarningIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { FieldDescription, FieldError } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { Textarea } from '~/components/ui/textarea'
import { ChoiceCards } from '~/features/data/database/database-form-sections'
import { cn } from '~/lib/cn'
import { inputType } from '~/lib/connector-display'
import type { SavedSettings, SourceAccount } from '~/lib/engine'
import { booleanValue } from './boolean-setting'
import { ChoiceSelect } from './choice-select'
import { chosenChoice, offeredChoices } from './choice-setting'
import {
  accountLine as accountLineOf,
  narrowingNotice,
  removedItems,
  type CompactRow,
  type settingNow,
} from './compact-settings'
import type { CompactSettingsDraftState, createCompactSettingsDraft } from './compact-settings-draft-store'
import { ALL, type Selection } from './field-options'
import { ConnectedAs, OptionalBadge, ProblemNote } from './field-status'
import { PickerField } from './option-picker'
import type { ConfigField } from './setup-progress'
import { HowToCreate } from './setup-steps'
import { StructuredListField } from './structured-list-field'
import type { FieldOptions } from './use-field-options'

type CompactDraftStore = ReturnType<typeof createCompactSettingsDraft>

export interface CompactFieldContext {
  saved: SavedSettings
  current: ReturnType<typeof settingNow>
  values: CompactSettingsDraftState['values']
  selections: CompactSettingsDraftState['selections']
  structuredLists: CompactSettingsDraftState['structuredLists']
  readingKeys: ReadonlySet<string>
  options: FieldOptions
  draftStore: CompactDraftStore
  onEdited: (key: string) => void
  onValueChange: (key: string, value: string) => void
  onSelectionChange: (key: string, value: Selection) => void
}

function fieldPlaceholder(field: ConfigField, saved: SavedSettings) {
  if (field.type === 'secret' && saved.credentials[field.key]) return 'A new value'
  return field.placeholder
}

interface CompactPickerFieldProps {
  field: ConfigField
  context: CompactFieldContext
}

function CompactPickerField({ field, context }: CompactPickerFieldProps) {
  const { saved, values, selections, options, draftStore, onValueChange, onSelectionChange } = context
  const selection = selections[field.key] ?? ALL
  const picker = (
    <PickerField
      field={field}
      options={options}
      labelled={false}
      selection={selection}
      onSelect={(value) => onSelectionChange(field.key, value)}
      choice={values[field.key] ?? ''}
      onChoose={(value) => onValueChange(field.key, value)}
      onConfirmHosts={draftStore.confirmHosts}
    />
  )
  if (field.type !== 'list') return picker
  const { load } = options.picker(field.key)
  const listed = load?.status === 'loaded' ? load.options.map((option) => option.value) : []
  const notice = narrowingNotice(field, removedItems(saved.config[field.key], selection, listed))
  return (
    <div className="flex flex-col gap-2">
      {picker}
      {notice && (
        <FieldDescription className="flex items-center gap-1">
          <WarningIcon className="size-3 shrink-0" />
          {notice}
        </FieldDescription>
      )}
    </div>
  )
}

interface CompactOpenedFieldProps {
  field: ConfigField
  context: CompactFieldContext
}

export function CompactOpenedField({ field, context }: CompactOpenedFieldProps) {
  const {
    saved,
    current,
    values,
    structuredLists,
    readingKeys,
    options,
    draftStore,
    onEdited,
    onValueChange,
  } = context
  if (field.type === 'structured_list') {
    return (
      <StructuredListField
        field={field}
        entries={structuredLists[field.key] ?? []}
        options={options}
        onAdd={() => {
          draftStore.addStructuredItem(field)
          onEdited(field.key)
        }}
        onRemove={(index) => {
          draftStore.removeStructuredItem(field.key, index)
          onEdited(field.key)
        }}
        onChange={(index, subKey, value) => {
          draftStore.setStructuredValue(field.key, index, subKey, value)
          onEdited(field.key)
        }}
        onConfirmHosts={draftStore.confirmHosts}
      />
    )
  }
  if (field.options) return <CompactPickerField field={field} context={context} />

  const id = `setting-${field.key}`
  switch (field.type) {
    case 'choice':
      return readingKeys.has(field.key) ? (
        <ChoiceCards
          field={field}
          offered={offeredChoices(field, current)}
          chosen={chosenChoice(field, current)}
          onChoose={(value) => onValueChange(field.key, value)}
        />
      ) : (
        <ChoiceSelect
          field={field}
          offered={offeredChoices(field, current)}
          chosen={chosenChoice(field, current)}
          labelled={false}
          onChoose={(value) => onValueChange(field.key, value)}
        />
      )
    case 'boolean':
      return (
        <Checkbox
          id={id}
          aria-label={field.label}
          checked={booleanValue(field, values[field.key])}
          onCheckedChange={(checked) => onValueChange(field.key, String(checked))}
        />
      )
    case 'list':
      return (
        <Textarea
          id={id}
          aria-label={field.label}
          spellCheck={false}
          placeholder={field.placeholder ? `${field.placeholder}\n…` : 'One per line'}
          value={values[field.key] ?? ''}
          onChange={(event) => onValueChange(field.key, event.target.value)}
        />
      )
    case 'cursors':
    case 'number':
    case 'path':
    case 'secret':
    case 'snapshot-days':
    case 'string':
    case 'tables':
      return (
        <Input
          id={id}
          aria-label={field.label}
          type={inputType(field)}
          spellCheck={false}
          placeholder={fieldPlaceholder(field, saved)}
          value={values[field.key] ?? ''}
          onChange={(event) => onValueChange(field.key, event.target.value)}
        />
      )
  }
}

interface AccountStatusLineProps {
  field: ConfigField
  account: SourceAccount | undefined
  options: FieldOptions
  changes: Record<string, unknown>
}

function AccountStatusLine({ field, account, options, changes }: AccountStatusLineProps) {
  if (options.account.field !== field.key) return null
  const replaced = changes[field.key] !== undefined ? options.account.account : undefined
  const line = accountLineOf(account, replaced)
  if (!line) return null
  if ('different' in line) return <FieldError>{line.different}</FieldError>
  return <ConnectedAs label={line.connected} />
}

interface CompactRowActionProps {
  opened: boolean
  summary: string | null
  action: string
  onOpen: () => void
  onClose: () => void
}

function CompactRowAction({ opened, summary, action, onOpen, onClose }: CompactRowActionProps) {
  if (!opened) {
    return (
      <Button type="button" variant="outline" size="sm" onClick={onOpen}>
        {action}
      </Button>
    )
  }
  if (summary === null) return null
  return (
    <Button type="button" variant="ghost" size="sm" onClick={onClose}>
      Cancel
    </Button>
  )
}

interface CompactSettingRowProps {
  row: CompactRow
  opened: boolean
  panel: boolean
  account: SourceAccount | undefined
  changes: Record<string, unknown>
  context: CompactFieldContext
  onOpen: (field: ConfigField) => void
  onClose: (key: string) => void
}

export function CompactSettingRow({
  row,
  opened,
  panel,
  account,
  changes,
  context,
  onOpen,
  onClose,
}: CompactSettingRowProps) {
  const { field } = row
  const problem = context.options.problemAt(field.key)
  return (
    <div
      className={cn('flex flex-col gap-2 py-3', panel ? 'px-4' : 'border-divider border-b last:border-b-0')}
    >
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="inline-flex items-center gap-2 text-ui font-medium">
            {field.label}
            {row.optional && <OptionalBadge />}
          </span>
          {!opened && row.summary && (
            <span className="text-muted-foreground truncate text-xs">{row.summary}</span>
          )}
        </div>
        <CompactRowAction
          opened={opened}
          summary={row.summary}
          action={row.action}
          onOpen={() => onOpen(field)}
          onClose={() => onClose(field.key)}
        />
      </div>
      {opened && (
        <>
          <CompactOpenedField field={field} context={context} />
          {field.description && <FieldDescription>{field.description}</FieldDescription>}
          {row.guide.length > 0 && <HowToCreate steps={row.guide} />}
        </>
      )}
      <AccountStatusLine field={field} account={account} options={context.options} changes={changes} />
      {problem && <ProblemNote problem={problem} />}
    </div>
  )
}
