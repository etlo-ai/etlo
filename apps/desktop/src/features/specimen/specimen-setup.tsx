import { SectionTitle } from '~/components/section'
import { colorText } from '@etlo/theme'
import { ColorField } from '~/components/color-field'
import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { DatePicker } from '~/components/date-picker'
import { Button } from '~/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '~/components/ui/card'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '~/components/ui/field'
import {
  Progress,
  ProgressIndicator,
  ProgressLabel,
  ProgressTrack,
  ProgressValue,
} from '~/components/ui/progress'
import { AddedSourceCard } from '~/features/chat/added-source-card'
import { DashboardCard } from '~/features/chat/dashboard-card'
import type { AddedSourceOutput } from '~/features/chat/added-source'
import type { SaveDashboardPart } from '~/features/chat/dashboard-card-view'
import { ChoiceSelect } from '~/features/connectors/choice-select'
import { ALL, type Selection } from '~/features/connectors/field-options'
import { ConfirmHosts, PickerField } from '~/features/connectors/option-picker'
import type { ConfigField, SetupPage } from '~/features/connectors/setup-progress'
import { SetupStepPage, SetupStepper } from '~/features/connectors/setup-steps'
import { StructuredListField } from '~/features/connectors/structured-list-field'
import type { StructuredListEntryDraft } from '~/features/connectors/structured-list-setting'
import type { FieldOptions } from '~/features/connectors/use-field-options'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

function noop() {}

const REGION_FIELD: ConfigField = {
  key: 'region',
  label: 'Data region',
  type: 'choice',
  required: true,
  choices: [
    { value: 'us', label: 'United States', description: 'api.us.example.com' },
    { value: 'eu', label: 'European Union', description: 'api.eu.example.com' },
  ],
}

const REGION_CHOICES = [
  { value: 'us', label: 'United States', description: 'api.us.example.com' },
  { value: 'eu', label: 'European Union', description: 'api.eu.example.com' },
]

const PROJECTS_FIELD: ConfigField = {
  key: 'projects',
  label: 'Projects',
  type: 'list',
  required: false,
  description: 'Choose which projects sync into DuckDB.',
}

const REPORTS_LIST_FIELD: ConfigField = {
  key: 'reports',
  label: 'Custom reports',
  itemLabel: 'Report',
  type: 'structured_list',
  required: false,
  fields: [
    { key: 'name', label: 'Report name', type: 'string', required: true, placeholder: 'Weekly pipeline' },
    { key: 'lookback_days', label: 'Lookback days', type: 'number', required: false, placeholder: '30' },
    { key: 'include_archived', label: 'Include archived records', type: 'boolean', required: false },
  ],
}

const SETUP_PAGE: Extract<SetupPage, { kind: 'step' }> = {
  kind: 'step',
  intro: 'Create a read-only token so Etlo can sync your workspace.',
  step: {
    title: 'Create API token',
    url: 'https://app.example.com/settings/tokens',
    path: ['Settings', 'API', 'Personal tokens'],
    detail: 'Choose **Read-only** access so this key cannot modify workspace data.',
    permissions: ['deals:read', 'contacts:read'],
  },
  fields: [REGION_FIELD],
  notes: ['Tokens are encrypted in your OS keychain and never logged.'],
}

const PICKER_OPTIONS: FieldOptions = {
  picker: (key) =>
    key === 'projects'
      ? {
          locked: false,
          loading: false,
          load: {
            status: 'loaded',
            complete: true,
            options: [
              { value: 'proj_core', label: 'Core analytics' },
              { value: 'proj_rev', label: 'Revenue ops' },
              { value: 'proj_growth', label: 'Growth experiments' },
            ],
          },
          error: undefined,
        }
      : { locked: true, loading: false, load: undefined, error: undefined },
  problemAt: () => undefined,
  checking: new Set(),
  unusable: new Set(),
  collapsed: () => null,
  account: { field: undefined, account: undefined, checking: false, refused: false, problem: undefined },
}

const SAMPLE_ENTRIES: StructuredListEntryDraft[] = [
  { name: 'Weekly pipeline', lookback_days: '30', include_archived: false },
]

const SYNCING_SOURCE: AddedSourceOutput = {
  id: 'hubspot',
  name: 'HubSpot CRM',
  schema: 'raw_hubspot',
  status: 'syncing',
  streams: ['deals', 'contacts', 'companies'],
  streamsOff: [],
  progress: { streamsDone: 2, streamsTotal: 3, stream: 'companies', records: 14820 },
}

const SYNCED_SOURCE: AddedSourceOutput = {
  id: 'stripe',
  name: 'Stripe Billing',
  schema: 'raw_stripe',
  status: 'added',
  streams: ['charges', 'subscriptions'],
  streamsOff: [],
  firstSync: {
    status: 'succeeded',
    records: 9410,
    tables: ['charges', 'subscriptions'],
    error: undefined,
  },
}

const SAVED_DASHBOARD_PART: SaveDashboardPart = {
  type: 'tool-save_dashboard',
  toolCallId: 'spec-dash-saved',
  state: 'output-available',
  input: {
    id: 'sales-overview',
    title: 'Sales overview',
    blocks: [
      { id: 'w-kpi', type: 'kpi', title: 'Open pipeline', sql: 'select 1' },
      { id: 'w-chart', type: 'bar', title: 'Monthly bookings', sql: 'select 1' },
      { id: 'w-table', type: 'table', title: 'Top deals', sql: 'select 1' },
    ],
  },
  output: {
    saved: true,
    dashboard: 'sales-overview',
    blocks: 3,
    liveValues: [],
    unresolved: [],
    valueChanges: {
      changed: [],
      failingModels: [],
      notListed: 0,
      unchanged: 0,
      stillFailing: 0,
      added: 3,
      removed: 0,
      othersMoved: { widgets: 0, causes: [] },
    },
    cost: { models: [], widgets: { slowest: [], others: { count: 0, totalQueryMs: 0 } } },
  },
}

const REFUSED_DASHBOARD_PART: SaveDashboardPart = {
  type: 'tool-save_dashboard',
  toolCallId: 'spec-dash-refused',
  state: 'output-available',
  input: {
    id: 'retention',
    title: 'Retention cohort',
    blocks: [{ id: 'w-cohort', type: 'table', title: 'Weekly retention', sql: 'select 1' }],
  },
  output: {
    saved: false,
    errors: [{ widget: 'w-cohort', error: 'Column "signup_week" not found in models.users.' }],
  },
}

const createSpecimenDateStore = () => createStore('2026-04-12', (_read, set) => ({ set }))
const createSpecimenColorStore = () =>
  createStore(colorText({ l: 0.62, c: 0.16, h: 250 }), (_read, set) => ({ set }))
const createSpecimenDeleteDialogStore = () =>
  createStore(false, (_read, set) => ({
    open: () => set(true),
    close: () => set(false),
    setOpen: set,
  }))
const createSpecimenRegionStore = () => createStore('us', (_read, set) => ({ set }))
const createSpecimenProjectsStore = () => createStore(ALL as Selection, (_read, set) => ({ set }))

function SpecimenCompositesCard() {
  const dateStore = useLocalStore(createSpecimenDateStore)
  const dateValue = useStore(dateStore)
  const colorStore = useLocalStore(createSpecimenColorStore)
  const colorValue = useStore(colorStore)
  const deleteDialog = useLocalStore(createSpecimenDeleteDialogStore)
  const deleteOpen = useStore(deleteDialog)

  return (
    <Card>
      <CardHeader>
        <CardTitle>Composites & Progress</CardTitle>
        <CardDescription>UI SDK Progress alongside Etlo composite controls.</CardDescription>
      </CardHeader>
      <CardContent>
        <FieldGroup>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel>Date picker</FieldLabel>
              <DatePicker value={dateValue} onChange={dateStore.set} aria-label="Start date" />
            </Field>
            <Field>
              <FieldLabel>Accent color</FieldLabel>
              <ColorField value={colorValue} onChange={colorStore.set} aria-label="Accent color" />
            </Field>
          </div>
          <Progress value={3} min={1} max={5}>
            <div className="flex items-center justify-between gap-2">
              <ProgressLabel>Connector sync</ProgressLabel>
              <ProgressValue />
            </div>
            <ProgressTrack>
              <ProgressIndicator />
            </ProgressTrack>
          </Progress>
          <Progress value={null} aria-label="Checking credentials" />
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={deleteDialog.open}>
              Confirm delete dialog
            </Button>
            <ConfirmDeleteDialog
              open={deleteOpen}
              onOpenChange={deleteDialog.setOpen}
              title="Delete HubSpot source?"
              description="Cached DuckDB tables for this source will be removed."
              action="Delete source"
              pending={false}
              onConfirm={deleteDialog.close}
            />
          </div>
        </FieldGroup>
      </CardContent>
    </Card>
  )
}

function SpecimenDynamicSetupCard() {
  const regionStore = useLocalStore(createSpecimenRegionStore)
  const region = useStore(regionStore)
  const projectsStore = useLocalStore(createSpecimenProjectsStore)
  const projects = useStore(projectsStore)
  const chosenRegion = REGION_CHOICES.find((choice) => choice.value === region)

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <SectionTitle>Dynamic Setup & Option Pickers</SectionTitle>
        <p className="text-muted-foreground text-xs">
          Schema-driven connector wizard steps, pickers, host trust prompt, and repeatable groups.
        </p>
      </div>
      <div className="flex max-w-2xl flex-col gap-4">
        <SetupStepper
          titles={['Connect account', 'Create API token', 'Pick streams']}
          current={1}
          done={[true, false, false]}
          intro={SETUP_PAGE.intro}
          onGo={noop}
        />
        <SetupStepPage
          page={SETUP_PAGE}
          showIntro={false}
          renderField={(field) => (
            <Field key={field.key}>
              <FieldLabel>{field.label}</FieldLabel>
              <ChoiceSelect
                field={field}
                offered={REGION_CHOICES}
                chosen={chosenRegion}
                labelled
                onChoose={regionStore.set}
              />
            </Field>
          )}
        />
        <PickerField
          field={PROJECTS_FIELD}
          options={PICKER_OPTIONS}
          labelled
          selection={projects}
          onSelect={projectsStore.set}
          choice=""
          onChoose={noop}
          onConfirmHosts={noop}
        />
        <ConfirmHosts hosts={['api.eu.example.com']} loads="options" onConfirm={noop} />
        <StructuredListField
          field={REPORTS_LIST_FIELD}
          labelled
          entries={SAMPLE_ENTRIES}
          options={PICKER_OPTIONS}
          onAdd={noop}
          onRemove={noop}
          onChange={noop}
          onConfirmHosts={noop}
        />
        <FieldDescription>All fields above render from connector schema fixtures.</FieldDescription>
      </div>
    </div>
  )
}

export function SpecimenSetup() {
  return (
    <section className="flex flex-col gap-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <SpecimenCompositesCard />
        <div className="flex flex-col gap-3">
          <SectionTitle>Agent Chat Cards</SectionTitle>
          <AddedSourceCard connector="hubspot" output={SYNCING_SOURCE} streaming />
          <AddedSourceCard connector="stripe" output={SYNCED_SOURCE} streaming={false} />
          <DashboardCard part={SAVED_DASHBOARD_PART} streaming={false} onOpenDashboard={noop} />
          <DashboardCard part={REFUSED_DASHBOARD_PART} streaming={false} onOpenDashboard={noop} />
        </div>
      </div>
      <SpecimenDynamicSetupCard />
    </section>
  )
}
