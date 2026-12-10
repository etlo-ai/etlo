import type { ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { PlusIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '~/components/ui/dialog'
import { FieldError, FieldGroup } from '~/components/ui/field'
import { Separator } from '~/components/ui/separator'
import { toast } from '~/components/ui/toast'
import { HostsLine } from '~/features/connectors/field-status'
import { pageTitle, type ConfigField } from '~/features/connectors/setup-progress'
import { SetupStepPage, SetupStepper } from '~/features/connectors/setup-steps'
import { useTypedHosts } from '~/features/connectors/typed-hosts'
import { useFieldOptions } from '~/features/connectors/use-field-options'
import { ConnectorPicker } from '~/features/data/sources/connector-picker'
import { usePrefillInNewChat } from '~/features/shell/editor-column'
import { served } from '~/lib/auth'
import { useEffectStore, useSelector } from '~/lib/effect-store'
import { client, type NewSourceInput } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { bastionKeyTestable } from '~/features/data/database/readiness-key'
import { ConnectionStringField } from '../database/connection-string-field'
import { ConnectionTestPanel } from '../database/connection-test-panel'
import {
  connectionRows,
  databaseSections,
  networkIncomplete,
  networkSummary,
  type DatabaseSections,
} from '../database/database-form'
import { ChoiceCards, FieldRow, FormSection, NetworkSettings } from '../database/database-form-sections'
import { ReplicationStatements } from '../database/replication-statements'
import { streamChoice } from '../database/stream-selection'
import {
  ChosenConnector,
  ConfirmReach,
  NameAndSchedule,
  SourceFormFooter,
  SourceStreamsField,
} from './source-form-chrome'
import {
  activeStructuredLists,
  callPending,
  chosenOption,
  connectionFieldsOf,
  connectionTestShown,
  dialogOpen,
  formError,
  formPages,
  formShown,
  initialSourceForm,
  lastPage,
  offeredChoices,
  pageReady,
  pickedFieldsOf,
  replicationWanted,
  sameShownForm,
  saveToast,
  settingAt,
  shownForm,
  sourceConfig,
  sourceFormReducer,
  statementsReady,
  stepsDone,
  testDraft,
  testReady,
  typedSettings,
  type FormToast,
  type HostsCall,
  type SaveCall,
  type ShownForm,
  type TestCall,
} from './source-form-reducer'
import { SourceSettingField, TablesSettingField, type SourceFieldContext } from './source-setting-field'
import { useSourceStreams } from './use-source-streams'
import { useSourceTables } from './use-source-tables'

function showToast(shown: FormToast | null) {
  if (shown) toast({ title: shown.title, description: shown.description, type: shown.kind })
}

export function useSourceDialog(save: (connector: string, input: NewSourceInput) => Promise<unknown>) {
  const create = useMutation({
    mutationFn: ({ connector, input }: SaveCall) => save(connector, input),
    onSuccess: (_answer, { input }) => {
      showToast(saveToast({ saved: input }))
      store.dispatch({ type: 'source-added' })
    },
    onError: (error) => showToast(saveToast({ failed: error })),
  })
  const hosts = useMutation({
    mutationFn: ({ connector, config }: HostsCall) => client.sources.hosts({ connector, config }),
  })
  const queryClient = useQueryClient()
  const tested = useMutation({
    mutationFn: ({ input }: TestCall) => client.sources.test(input),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.sourceReadiness.all }),
  })
  const store = useEffectStore(sourceFormReducer, () => initialSourceForm, {
    'check-hosts': (_state, { revision, call }, dispatch) => {
      hosts.mutate(call, {
        onSuccess: (reach) => dispatch({ type: 'hosts-checked', revision, config: call.config, reach }),
        onError: (error) => dispatch({ type: 'hosts-check-failed', revision, error }),
      })
    },
    'add-source': (_state, { call }) => {
      create.mutate(call)
    },
    'show-toast': (_state, { toast: shown }) => {
      showToast(shown)
    },
  })
  return { store, create, hosts, tested }
}

type SourceDialog = ReturnType<typeof useSourceDialog>

export function SourceForm({ dialog, onBack }: { dialog: SourceDialog; onBack?: () => void }) {
  const shown = useSelector(dialog.store, shownForm, sameShownForm)
  return shown && <ChosenSourceForm key={shown.formId} dialog={dialog} shown={shown} onBack={onBack} />
}

interface SourceFormSlots {
  connectionString: ReactNode
  connectionTest: ReactNode
  replicationStatements: ReactNode
  nameAndSchedule: ReactNode
}

function DatabaseFormBody({
  sections,
  context,
  slots,
}: {
  sections: DatabaseSections
  context: SourceFieldContext
  slots: SourceFormSlots
}) {
  const { form, tables, dispatch } = context
  const { connection, network, reading, tables: picked } = sections
  const renderField = (field: ConfigField) => (
    <SourceSettingField key={field.key} field={field} context={context} />
  )
  return (
    <>
      <FormSection step={1} title="Connection" description="Address and sign-in">
        {slots.connectionString}
        {connectionRows(connection).map((row) => (
          <FieldRow key={row[0]?.key} fields={row}>
            {row.map(renderField)}
          </FieldRow>
        ))}
        <NetworkSettings
          summary={networkSummary(network, (field) => chosenOption(form, field))}
          incomplete={networkIncomplete(network, (key) => settingAt(form, key))}
        >
          {network.map(renderField)}
        </NetworkSettings>
        {slots.connectionTest}
      </FormSection>
      <FormSection step={2} title="Tables" description="What syncs, and how">
        {reading.map((field) => (
          <ChoiceCards
            key={field.key}
            field={field}
            offered={offeredChoices(form, field)}
            chosen={chosenOption(form, field)}
            onChoose={(value) => dispatch({ type: 'setting-changed', key: field.key, value })}
          />
        ))}
        {picked.map((field) => (
          <TablesSettingField
            key={field.key}
            field={field}
            labelled={false}
            form={form}
            tables={tables}
            dispatch={dispatch}
          />
        ))}
        {slots.replicationStatements}
      </FormSection>
      <FormSection step={3} title="Source" description="Name and schedule">
        {slots.nameAndSchedule}
      </FormSection>
    </>
  )
}

function StandardFormBody({
  current,
  pageIndex,
  pageCount,
  context,
  slots,
}: {
  current: ReturnType<typeof formPages>[number]
  pageIndex: number
  pageCount: number
  context: SourceFieldContext
  slots: SourceFormSlots
}) {
  const renderField = (field: ConfigField) => (
    <SourceSettingField key={field.key} field={field} context={context} />
  )
  if (current.kind === 'step') {
    return (
      <>
        {pageIndex === 0 && slots.connectionString}
        <SetupStepPage page={current} showIntro={pageCount <= 1} renderField={renderField} />
      </>
    )
  }
  return (
    <>
      {pageIndex === 0 && slots.connectionString}
      {connectionFieldsOf(current).map(renderField)}
      {slots.connectionTest}
      {pickedFieldsOf(current).map(renderField)}
      {slots.replicationStatements}
      {current.fields.length > 0 && <Separator />}
      {slots.nameAndSchedule}
    </>
  )
}

function SourceFormPanels({
  current,
  form,
  pagesCount,
  context,
  draft,
  reach,
  shown,
  tested,
  onRunTest,
}: {
  current: ReturnType<typeof formPages>[number]
  form: ShownForm['form']
  pagesCount: number
  context: SourceFieldContext
  draft: ReturnType<typeof testDraft>
  reach: ReturnType<typeof useTypedHosts>
  shown: ShownForm
  tested: SourceDialog['tested']
  onRunTest: (accepting?: Record<string, string>) => void
}) {
  const { connector } = form
  const { dispatch } = context
  const connectionString = connector.connectionString && (
    <ConnectionStringField
      paste={form.paste}
      onPaste={(text) => dispatch({ type: 'connection-string-pasted', text })}
    />
  )
  const connectionTest = connector.hasTest && (
    <ConnectionTestPanel
      shown={connectionTestShown(shown, tested, draft)}
      ready={testReady(reach)}
      hosts={reach.hosts}
      onTest={() => onRunTest()}
      onAccept={({ host, fingerprint }) => onRunTest({ [host]: fingerprint })}
    />
  )
  const replicationStatements = replicationWanted(form) && (
    <ReplicationStatements
      draft={draft}
      ready={statementsReady(form, reach)}
      tunnelled={bastionKeyTestable(connector, draft.config)}
      statements={form.statements}
      onApprove={(names) => dispatch({ type: 'statements-approved', names })}
      onWithdraw={() => dispatch({ type: 'statements-withdrawn' })}
      onAcceptKey={({ host, fingerprint }) => onRunTest({ [host]: fingerprint })}
    />
  )
  const nameAndSchedule = (
    <NameAndSchedule
      connectorName={connector.name}
      name={form.name}
      schedule={form.schedule}
      onNameChange={(name) => dispatch({ type: 'name-typed', name })}
      onScheduleChange={(schedule) => dispatch({ type: 'schedule-picked', schedule })}
    />
  )
  const slots: SourceFormSlots = {
    connectionString,
    connectionTest,
    replicationStatements,
    nameAndSchedule,
  }
  const sections = current.kind === 'finish' ? databaseSections(current.fields) : null
  if (sections) {
    return <DatabaseFormBody sections={sections} context={context} slots={slots} />
  }
  return (
    <StandardFormBody
      current={current}
      pageIndex={form.page}
      pageCount={pagesCount}
      context={context}
      slots={slots}
    />
  )
}

function loadedStreamNames(load: ReturnType<typeof useSourceStreams>['load']) {
  return load?.status === 'loaded' ? load.streams.map((stream) => stream.name) : undefined
}

function ChosenSourceForm({
  dialog: { store, create, hosts, tested },
  shown,
  onBack,
}: {
  dialog: SourceDialog
  shown: ShownForm
  onBack?: () => void
}) {
  const { form } = shown
  const { connector } = form
  const { dispatch } = store
  const pages = formPages(form)
  const current = pages[form.page]
  if (!current) throw new Error(`The form has no page ${form.page + 1}`)

  const typed = typedSettings(form)
  const reach = useTypedHosts(connector, typed)
  const options = useFieldOptions(
    connector,
    typed,
    [...form.confirmedHosts, ...reach.hosts],
    undefined,
    activeStructuredLists(form),
  )
  const tables = useSourceTables({
    connector,
    typed,
    confirmedHosts: form.confirmedHosts,
    acceptedHostKeys: form.acceptedHostKeys,
    source: undefined,
  })
  const currentConfig = sourceConfig(form, options)
  const liveStreams = useSourceStreams({
    connector,
    config: currentConfig,
    confirmedHosts: form.confirmedHosts,
    source: undefined,
    enabled: current.kind === 'finish',
  })

  const draft = testDraft(form, options, reach.hosts)
  const runTest = (accepting: Record<string, string> = {}) =>
    tested.mutate(
      {
        formId: shown.formId,
        input: { ...draft, acceptedHostKeys: { ...draft.acceptedHostKeys, ...accepting } },
      },
      {
        onSuccess: (test) =>
          dispatch({
            type: 'connection-tested',
            hosts: reach.hosts,
            passed: test.status === 'passed',
            acceptedHostKeys: accepting,
          }),
      },
    )

  const fieldContext: SourceFieldContext = { form, options, tables, dispatch }
  const shownError = formError(shown, create, hosts)
  const pending = callPending(shown, create) || callPending(shown, hosts) || reach.reading
  const visibleStreams = loadedStreamNames(liveStreams.load)

  return (
    <>
      <DialogHeader>
        <ChosenConnector connector={connector} onBack={onBack} />
      </DialogHeader>
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault()
          dispatch({ type: 'submitted', config: currentConfig, visibleStreams })
        }}
      >
        <FieldGroup className="-mx-4 min-h-0 w-auto overflow-y-auto px-4 pt-1 pb-4">
          {pages.length > 1 && (
            <SetupStepper
              titles={pages.map(pageTitle)}
              current={form.page}
              done={stepsDone(form, options)}
              intro={current.kind === 'step' ? current.intro : undefined}
              onGo={(page) => dispatch({ type: 'page-chosen', page })}
            />
          )}
          <SourceFormPanels
            current={current}
            form={form}
            pagesCount={pages.length}
            context={fieldContext}
            draft={draft}
            reach={reach}
            shown={shown}
            tested={tested}
            onRunTest={runTest}
          />
          {current.kind === 'finish' && (
            <SourceStreamsField
              staticStreams={streamChoice(connector.streams)}
              liveLoad={liveStreams.load}
              picks={form.streamPicks}
              onToggle={(name, checked, defaultSelected) =>
                dispatch({ type: 'stream-toggled', name, checked, defaultSelected })
              }
              onConfirmHosts={(confirmed) => dispatch({ type: 'picker-hosts-confirmed', hosts: confirmed })}
              onRetry={liveStreams.retry}
            />
          )}
          <HostsLine hosts={reach.hosts} />
          {form.confirming && <ConfirmReach reach={form.confirming} />}
          {shownError && <FieldError>{shownError}</FieldError>}
        </FieldGroup>

        <SourceFormFooter
          page={form.page}
          last={lastPage(form)}
          schedule={form.schedule}
          confirming={form.confirming !== null}
          pending={pending}
          ready={pageReady(form, options, liveStreams.load)}
          onBack={() => dispatch({ type: 'page-chosen', page: form.page - 1 })}
        />
      </form>
    </>
  )
}

const SOURCE_DIALOG_LAYOUT = 'flex max-h-[calc(100dvh-4rem)] flex-col'

export const SOURCE_DIALOG_CLASS = `${SOURCE_DIALOG_LAYOUT} sm:max-w-2xl`

export function AddSourceDialog({
  variant = 'default',
  onBrowseCommunity,
}: {
  variant?: 'default' | 'outline'
  onBrowseCommunity: () => void
}) {
  const dialog = useSourceDialog((connector, input) => client.sources.create({ ...input, connector }))
  const { dispatch } = dialog.store
  const open = useSelector(dialog.store, dialogOpen)
  const chosen = useSelector(dialog.store, formShown)
  const prefillInNewChat = usePrefillInNewChat()
  const startInNewChat = (request: string) => {
    dispatch({ type: 'closed' })
    prefillInNewChat(request)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) =>
        dispatch(next ? { type: 'dialog-opened', connector: null } : { type: 'closed' })
      }
    >
      <DialogTrigger
        render={
          <Button variant={variant}>
            <PlusIcon data-icon="inline-start" />
            Add source
          </Button>
        }
      />
      <DialogContent size="lg" className={SOURCE_DIALOG_LAYOUT}>
        {chosen ? (
          <SourceForm dialog={dialog} onBack={() => dispatch({ type: 'back-pressed' })} />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Add source</DialogTitle>
              <DialogDescription>
                {served
                  ? 'Data is fetched by the engine and stored on the machine that runs it.'
                  : 'Data is fetched to this computer and stored locally.'}
              </DialogDescription>
            </DialogHeader>
            <ConnectorPicker
              onPick={(connector) => dispatch({ type: 'connector-picked', connector })}
              onBrowseCommunity={() => {
                dispatch({ type: 'closed' })
                onBrowseCommunity()
              }}
              onStartInNewChat={startInNewChat}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
