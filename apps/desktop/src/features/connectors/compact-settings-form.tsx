import type { ComponentProps, FormEvent, ReactNode } from 'react'
import { useMutation } from '@tanstack/react-query'
import { KeyIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '~/components/ui/field'
import { GroupLabel } from '~/components/group-label'
import { Panel } from '~/components/ui/panel'
import {
  addressSummary,
  connectionRows,
  databaseSections,
  groupEditing,
  networkSummary,
  savedRowsIncomplete,
  sectionRows,
} from '~/features/data/database/database-form'
import { FieldRow, NetworkSettings } from '~/features/data/database/database-form-sections'
import { HostKeyTrust } from '~/features/data/database/host-key-trust'
import { bastionKeyTestable } from '~/features/data/database/readiness-key'
import { ReplicationStatements } from '~/features/data/database/replication-statements'
import { cn } from '~/lib/cn'
import { useEffectStore, useLocalStore, useSelector, useStore } from '~/lib/effect-store'
import {
  client,
  type ConnectorSummary,
  type DraftInput,
  type SavedSettings,
  type SourceAccount,
} from '~/lib/engine'
import {
  choiceShown,
  compactRows,
  replicationChange,
  replicationSave,
  rowsOpenAtStart,
  settingNow,
  type CompactRow,
} from './compact-settings'
import {
  createCompactSettingsDraft,
  draftWithoutOptions,
  editedChanges,
} from './compact-settings-draft-store'
import { CompactOpenedField, CompactSettingRow, type CompactFieldContext } from './compact-settings-fields'
import {
  compactSettingsFor,
  compactSettingsReducer,
  confirmSending,
  keyAsked,
  keyCheckOf,
  readinessKeysOf,
  saveErrorShown,
  savePending,
  saveRequest,
  sendingCall,
  statementsOf,
  type SettingsSave,
  type SettingsSaveCall,
} from './compact-settings-reducer'
import type { Selection } from './field-options'
import { HostsLine, ProblemNote } from './field-status'
import type { ConfigField } from './setup-progress'
import { activeStructuredListKeys } from './structured-list-setting'
import { useTypedHosts } from './typed-hosts'
import { useFieldOptions } from './use-field-options'

interface CompactSettingsFormProps<Answer> {
  connector: ConnectorSummary
  saved: SavedSettings
  source?: string
  account?: SourceAccount
  onSave: (save: SettingsSave) => Promise<Answer>
  onSaved?: (answer: Answer) => void
  panel?: boolean
}

interface AddressSectionProps {
  group: CompactRow[]
  open: ReadonlySet<string>
  context: CompactFieldContext
}

function AddressSection({ group, open, context }: AddressSectionProps) {
  const { saved, options, draftStore, onEdited } = context
  const { editing, closed, cancellable } = groupEditing(group, open)
  return (
    <div className="flex flex-col gap-3 px-4 py-3">
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-ui font-medium">Address</span>
          {closed.length > 0 && (
            <span className="text-muted-foreground truncate text-xs">{addressSummary(group)}</span>
          )}
        </div>
        {closed.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => draftStore.openRows(closed, saved.config)}
          >
            Change
          </Button>
        ) : (
          cancellable && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                const keys = editing.map((field) => field.key)
                draftStore.closeRows(keys)
                for (const key of keys) onEdited(key)
              }}
            >
              Cancel
            </Button>
          )
        )}
      </div>
      {connectionRows(editing).map((row) => (
        <FieldRow key={row[0]?.key} fields={row}>
          {row.map((field) => {
            const problem = options.problemAt(field.key)
            return (
              <Field key={field.key}>
                <FieldLabel htmlFor={`setting-${field.key}`}>{field.label}</FieldLabel>
                <CompactOpenedField field={field} context={context} />
                {problem && <ProblemNote problem={problem} />}
              </Field>
            )
          })}
        </FieldRow>
      ))}
    </div>
  )
}

interface ReplicationNoticeProps {
  replication: ReturnType<typeof replicationChange>
  connector: ConnectorSummary
  savedConfig: Record<string, unknown>
  changes: Record<string, unknown>
  source: string | undefined
  reach: ReturnType<typeof useTypedHosts>
  readinessKeys: ReturnType<typeof readinessKeysOf>
  statements: ReturnType<typeof statementsOf>
  onApprove: ComponentProps<typeof ReplicationStatements>['onApprove']
  onWithdraw: () => void
  onAcceptKey: (key: { host: string; fingerprint: string }) => void
}

function ReplicationNotice({
  replication,
  connector,
  savedConfig,
  changes,
  source,
  reach,
  readinessKeys,
  statements,
  onApprove,
  onWithdraw,
  onAcceptKey,
}: ReplicationNoticeProps) {
  if (replication === 'turned off') {
    return (
      <FieldDescription className="pt-4">
        Saving drops the slot and publication Etlo made. Tables are read by query from the next sync.
      </FieldDescription>
    )
  }
  if (replication !== 'turned on' && replication !== 'moved') return null
  return (
    <>
      {replication === 'moved' && (
        <FieldDescription className="pt-4">
          Saving drops the slot and publication in the old database. The next sync makes them in the new one,
          with the statements below.
        </FieldDescription>
      )}
      {source !== undefined && (
        <div className="pt-4">
          <ReplicationStatements
            draft={{
              connector: connector.id,
              config: changes,
              source,
              confirmedHosts: reach.hosts,
              acceptedHostKeys: readinessKeys,
            }}
            ready={!reach.reading}
            tunnelled={bastionKeyTestable(connector, { ...savedConfig, ...changes })}
            statements={statements}
            onApprove={onApprove}
            onWithdraw={onWithdraw}
            onAcceptKey={onAcceptKey}
          />
        </div>
      )}
    </>
  )
}

interface SaveAnswerSectionProps {
  hosts: string[]
  nothingChanged: boolean
  pending: boolean
  confirmPending: boolean
  sending: boolean
  error: string | null
  hostKey: ReturnType<typeof keyAsked>
  onConfirm: () => void
  onAcceptKey: (key: { host: string; fingerprint: string }) => void
}

function SaveAnswerSection({
  hosts,
  nothingChanged,
  pending,
  confirmPending,
  sending,
  error,
  hostKey,
  onConfirm,
  onAcceptKey,
}: SaveAnswerSectionProps) {
  const confirm = nothingChanged && (
    <Button
      type="button"
      variant="outline"
      size="xs"
      pending={confirmPending}
      disabled={pending}
      onClick={onConfirm}
    >
      Confirm
    </Button>
  )
  return (
    <>
      <HostsLine hosts={hosts}>{confirm}</HostsLine>
      {error && <FieldError>{error}</FieldError>}
      {hostKey && (
        <div className="text-xs">
          <HostKeyTrust hostKey={hostKey} pending={sending} onAccept={onAcceptKey} />
        </div>
      )}
    </>
  )
}

interface CompactFormShellProps {
  panel: boolean
  hasSecrets: boolean
  pending: boolean
  nothingChanged: boolean
  showSaveSpinner: boolean
  body: ReactNode
  replication: ReactNode
  answer: ReactNode
  onSubmit: (event: FormEvent) => void
}

function CompactFormShell({
  panel,
  hasSecrets,
  pending,
  nothingChanged,
  showSaveSpinner,
  body,
  replication,
  answer,
  onSubmit,
}: CompactFormShellProps) {
  const keychainNote = hasSecrets && (
    <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <KeyIcon className="size-3 shrink-0" />
      Secrets stay in your keychain, hidden from the agent.
    </p>
  )
  const submit = (
    <Button
      type="submit"
      className={cn(!panel && 'self-start')}
      pending={showSaveSpinner}
      disabled={pending || nothingChanged}
    >
      Save settings
    </Button>
  )
  if (panel) {
    return (
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={onSubmit}>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
          {body}
          {replication}
        </div>
        <div className="border-divider flex flex-col gap-3 border-t px-6 py-3">
          {answer}
          <div className="flex items-center gap-4">
            <div className="min-w-0 flex-1">{keychainNote}</div>
            {submit}
          </div>
        </div>
      </form>
    )
  }
  return (
    <form className="flex flex-col gap-4" onSubmit={onSubmit}>
      <div className="flex flex-col">{body}</div>
      {replication}
      {keychainNote}
      {answer}
      {submit}
    </form>
  )
}

export function CompactSettingsForm<Answer>({
  connector,
  saved,
  source,
  account,
  onSave,
  onSaved,
  panel = false,
}: CompactSettingsFormProps<Answer>) {
  const fields = connector.configFields
  const draftStore = useLocalStore(() =>
    createCompactSettingsDraft(rowsOpenAtStart(compactRows(connector.setup, fields, saved, {}))),
  )
  const draftState = useStore(draftStore)
  const { values, open, selections, structuredLists, confirmedHosts } = draftState
  const rows = compactRows(connector.setup, fields, saved, values)
  const current = settingNow(saved, values)
  const sections = databaseSections(fields)
  const readingKeys = new Set(sections?.reading.map((field) => field.key))

  const draftForHosts = editedChanges(rows, draftState, current)
  const draft = draftWithoutOptions(fields, draftForHosts)
  const reach = useTypedHosts(connector, { ...saved.config, ...draftForHosts }, source !== undefined)
  const savedReach = useTypedHosts(connector, saved.config, source !== undefined)
  const addressChanged = reach.hosts.join() !== savedReach.hosts.join()
  const activeStructuredLists = activeStructuredListKeys(structuredLists)
  const options = useFieldOptions(
    connector,
    draft,
    [...confirmedHosts, ...reach.hosts],
    {
      source,
      saved: (key) => rows.some((row) => row.field.key === key && row.summary !== null),
      open,
    },
    activeStructuredLists,
  )
  const changes = editedChanges(rows, draftState, current, options.collapsed)

  const save = useMutation({
    mutationFn: (call: SettingsSaveCall) => onSave(call),
    onSuccess: (answer) => {
      draftStore.clearAfterSave()
      onSaved?.(answer)
    },
  })
  const tested = useMutation({ mutationFn: (input: DraftInput) => client.sources.test(input) })
  const approvalTiedTo = connector.sourceRead?.databaseBy ?? []
  const store = useEffectStore(compactSettingsReducer, () => compactSettingsFor(approvalTiedTo), {
    save: (_state, { call }, dispatch) => {
      save.mutate(call, { onError: () => dispatch({ type: 'save-refused', call }) })
    },
    'test-edited': (_state, { call, input }, dispatch) => {
      tested.mutate(input, {
        onSuccess: (test) => dispatch({ type: 'edited-tested', call, test }),
        onError: () => dispatch({ type: 'edited-test-failed', call }),
      })
    },
    'reset-save': () => {
      save.reset()
    },
  })
  const { dispatch } = store
  const statements = useSelector(store, statementsOf)
  const keyCheck = useSelector(store, keyCheckOf)
  const readinessKeys = useSelector(store, readinessKeysOf)

  const replication = replicationChange(connector.sourceRead, saved.config, changes)
  const replicationSaved = replicationSave(replication, statements)

  function changesEdited(key: string) {
    dispatch({ type: 'settings-edited', key })
  }

  function openRow(field: ConfigField) {
    draftStore.openRow(field, saved.config[field.key])
  }

  function closeRow(key: string) {
    draftStore.closeRow(key)
    changesEdited(key)
  }

  function setValue(key: string, value: string) {
    draftStore.setValue(key, value)
    changesEdited(key)
  }

  function setSelection(key: string, value: Selection) {
    draftStore.setSelection(key, value)
    changesEdited(key)
  }

  const fieldContext: CompactFieldContext = {
    saved,
    current,
    values,
    selections,
    structuredLists,
    readingKeys,
    options,
    draftStore,
    onEdited: changesEdited,
    onValueChange: setValue,
    onSelectionChange: setSelection,
  }

  function renderRow(row: CompactRow) {
    return (
      <CompactSettingRow
        key={row.field.key}
        row={row}
        opened={open.has(row.field.key)}
        panel={panel}
        account={account}
        changes={changes}
        context={fieldContext}
        onOpen={openRow}
        onClose={closeRow}
      />
    )
  }

  function renderBody() {
    if (!panel) return rows.map(renderRow)
    if (!sections) {
      return (
        <Panel>
          <div className="divide-divider divide-y">{rows.map(renderRow)}</div>
        </Panel>
      )
    }
    const { address, network, reading } = sectionRows(rows, sections)
    return (
      <div className="flex flex-col gap-6">
        <section aria-label="Database" className="flex flex-col gap-2">
          <GroupLabel as="h3">Database</GroupLabel>
          <Panel>
            <AddressSection group={address} open={open} context={fieldContext} />
          </Panel>
        </section>
        <NetworkSettings
          summary={networkSummary(
            network.map(({ field }) => field),
            (field) => choiceShown(field, saved, values, open),
          )}
          incomplete={savedRowsIncomplete(network, current)}
          bodyClassName="divide-divider divide-y"
        >
          {network.map(renderRow)}
        </NetworkSettings>
        <section aria-label="Syncing" className="flex flex-col gap-2">
          <GroupLabel as="h3">Syncing</GroupLabel>
          <Panel>
            <div className="divide-divider divide-y">{reading.map(renderRow)}</div>
          </Panel>
        </section>
      </div>
    )
  }

  if (fields.length === 0) {
    const empty = <p className="text-muted-foreground text-xs">This connector has no settings.</p>
    return panel ? <div className="p-6">{empty}</div> : empty
  }

  const sending = sendingCall(keyCheck, save)
  const pending = savePending(sending, reach.reading, replicationSaved)
  const nothingChanged = Object.keys(changes).length === 0
  const confirmPending = confirmSending(sending)

  function requestOf(changesSent: Record<string, unknown>, confirming: boolean) {
    return saveRequest({
      connector,
      source,
      savedConfig: saved.config,
      changes: changesSent,
      confirming,
      confirmedHosts: [...confirmedHosts, ...reach.hosts],
      replication: replicationSaved,
      acceptedHostKeys: readinessKeys,
    })
  }

  function submitted(event: FormEvent) {
    event.preventDefault()
    dispatch({ type: 'submitted', request: requestOf(changes, addressChanged) })
  }

  return (
    <CompactFormShell
      panel={panel}
      hasSecrets={fields.some((field) => field.type === 'secret')}
      pending={pending}
      nothingChanged={nothingChanged}
      showSaveSpinner={sending !== null && !confirmPending}
      body={renderBody()}
      replication={
        <ReplicationNotice
          replication={replication}
          connector={connector}
          savedConfig={saved.config}
          changes={changes}
          source={source}
          reach={reach}
          readinessKeys={readinessKeys}
          statements={statements}
          onApprove={(names, shown) => dispatch({ type: 'statements-approved', names, shown })}
          onWithdraw={() => dispatch({ type: 'statements-withdrawn' })}
          onAcceptKey={({ host, fingerprint }) =>
            dispatch({ type: 'readiness-key-accepted', host, fingerprint })
          }
        />
      }
      answer={
        <SaveAnswerSection
          hosts={reach.hosts}
          nothingChanged={nothingChanged}
          pending={pending}
          confirmPending={confirmPending}
          sending={sending !== null}
          error={saveErrorShown(keyCheck, save)}
          hostKey={keyAsked(keyCheck)}
          onConfirm={() => dispatch({ type: 'submitted', request: requestOf({}, true) })}
          onAcceptKey={({ host, fingerprint }) => dispatch({ type: 'key-accepted', host, fingerprint })}
        />
      }
      onSubmit={submitted}
    />
  )
}
