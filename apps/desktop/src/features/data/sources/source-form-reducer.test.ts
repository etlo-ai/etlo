import { describe, expect, test } from 'bun:test'
import { TUNNEL_FIELDS } from '@etlo/connector-sdk/tunnel-settings'
import { ALL } from '~/features/connectors/field-options'
import type { ConfigField } from '~/features/connectors/setup-progress'
import { EngineError, type ConnectionTest, type FormConnector, type SourceReach } from '~/lib/engine'
import { reducerTester } from '~/lib/reducer-tester'
import {
  callPending,
  chosenOption,
  connectionTestShown,
  formError,
  formPages,
  formShown,
  initialSourceForm,
  lastPage,
  offeredChoices,
  pageReady,
  replicationDraft,
  replicationWanted,
  sameShownForm,
  saveToast,
  settingFilled,
  shownForm,
  sourceConfig,
  sourceFormReducer,
  stepsDone,
  typedSettings,
  connectionFieldsOf,
  pickedFieldsOf,
  statementsReady,
  testDraft,
  testReady,
  type ChosenForm,
  type SourceFormEvent,
  type SourceFormState,
} from './source-form-reducer'

const fields: ConfigField[] = [
  { key: 'team', label: 'Team', type: 'string', required: true },
  { key: 'tags', label: 'Tags', type: 'list', required: false },
  { key: 'archived', label: 'Archived', type: 'boolean', required: false, default: true },
  { key: 'board', label: 'Board', type: 'string', required: true, options: true },
  { key: 'boards', label: 'Boards', type: 'list', required: false, options: true },
]

const probe: FormConnector = {
  id: 'probe',
  name: 'Probe',
  description: '',
  category: null,
  configFields: [],
  setup: null,
  hasIcon: false,
  hasAccount: false,
  hasTest: false,
  hasStreamTemplates: false,
  sourceRead: null,
  connectionString: null,
  streams: null,
}

const twoPages: FormConnector = {
  ...probe,
  id: 'two_pages',
  configFields: [{ key: 'team', label: 'Team', type: 'string', required: true }],
  setup: { steps: [{ title: 'Name your team', fields: ['team'] }], notes: [] },
}

const withFields: FormConnector = { ...probe, configFields: fields }

const opened = (connector: FormConnector | null = probe): SourceFormEvent => ({
  type: 'dialog-opened',
  connector,
})

function dialog(...events: SourceFormEvent[]) {
  return reducerTester(sourceFormReducer, initialSourceForm).send(...events)
}

function formOf(state: SourceFormState): ChosenForm {
  if (!state.form) throw new Error('no form shown')
  return state.form
}

const fixedReach: SourceReach = {
  hosts: [{ host: 'api.example.com', kind: 'fixed', name: 'api.example.com' }],
  scriptHosts: [],
  posts: [],
}

const typedReach: SourceReach = {
  hosts: [{ host: 'crm.acme.test', kind: 'typed', name: 'crm.acme.test' }],
  scriptHosts: [],
  posts: [],
}

const scriptReach: SourceReach = {
  hosts: [{ host: 'app.example.com', kind: 'fixed', name: 'app.example.com' }],
  scriptHosts: ['cdn.example-cdn.com'],
  posts: [],
}

const typed = (key: string, value: string): SourceFormEvent => ({ type: 'setting-changed', key, value })

const submitted = (config: Record<string, unknown>): SourceFormEvent => ({ type: 'submitted', config })

const checked = (steps: ReturnType<typeof dialog>, revision: number, reach: SourceReach, config = {}) =>
  steps.send({ type: 'hosts-checked', revision, config, reach })

const added = {
  name: 'Probe',
  config: { team: 'alpha' },
  scheduleMinutes: 60,
  streams: undefined,
  confirmedHosts: [],
  confirmedScriptHosts: [],
  approvedPosts: [],
}

test('a connector with two pages goes to the second on submit, then checks the hosts, then adds the source with the reach checked', () => {
  const steps = dialog(
    opened(null),
    { type: 'connector-picked', connector: twoPages },
    typed('team', 'alpha'),
  )
  steps.send(submitted({ team: 'alpha' }))
  expect(formOf(steps.state()).page).toBe(1)
  expect(lastPage(formOf(steps.state()))).toBe(true)
  expect(steps.effects()).toEqual([])

  steps.send(submitted({ team: 'alpha' }))
  const { revision, formId } = steps.state()
  expect(steps.effects()).toEqual([
    { type: 'check-hosts', revision, call: { formId, connector: 'two_pages', config: { team: 'alpha' } } },
  ])

  checked(steps, revision, fixedReach, { team: 'alpha' })
  expect(steps.effects().slice(1)).toEqual([
    { type: 'add-source', call: { formId, connector: 'two_pages', input: added } },
  ])
})

test('the source is added with the name, refresh and streams the form holds, and the typed hosts the check found', () => {
  const steps = dialog(
    opened(),
    { type: 'name-typed', name: 'Acme CRM' },
    { type: 'schedule-picked', schedule: '0' },
    { type: 'stream-toggled', name: 'deals', checked: false, defaultSelected: true },
    submitted({ url: 'https://crm.acme.test' }),
  )
  checked(steps, steps.state().revision, typedReach, { url: 'https://crm.acme.test' })
  expect(steps.effects()[1]).toMatchObject({
    type: 'add-source',
    call: {
      input: {
        name: 'Acme CRM',
        config: { url: 'https://crm.acme.test' },
        scheduleMinutes: undefined,
        streams: { deals: { enabled: false } },
        confirmedHosts: ['crm.acme.test'],
        confirmedScriptHosts: [],
        approvedPosts: [],
      },
    },
  })
})

test('a host that asks for approval shows the reach, and confirming adds the source with it', () => {
  const steps = dialog(opened(), submitted({ team: 'alpha' }))
  checked(steps, steps.state().revision, scriptReach, { team: 'alpha' })
  expect(formOf(steps.state()).confirming).toEqual(scriptReach)
  expect(steps.effects()).toHaveLength(1)

  steps.send(submitted({ team: 'alpha' }))
  expect(steps.effects()[1]).toMatchObject({
    type: 'add-source',
    call: { input: { ...added, confirmedScriptHosts: ['cdn.example-cdn.com'] } },
  })
})

test('a setting changed while the approval shows lets go of the reach, so the next submit checks the hosts again', () => {
  const steps = dialog(opened(), submitted({ team: 'alpha' }))
  const asked = steps.state().revision
  checked(steps, asked, scriptReach, { team: 'alpha' })
  steps.send(typed('team', 'beta'))
  expect(formOf(steps.state()).confirming).toBeNull()

  steps.send(submitted({ team: 'beta' }))
  expect(steps.effects()).toMatchObject([
    { type: 'check-hosts', revision: asked, call: { config: { team: 'alpha' } } },
    { type: 'check-hosts', revision: steps.state().revision, call: { config: { team: 'beta' } } },
  ])
})

test('going to another page lets go of the reach being confirmed', () => {
  const steps = dialog(opened(null), { type: 'connector-picked', connector: twoPages })
  steps.send({ type: 'page-chosen', page: 1 }, submitted({}))
  checked(steps, steps.state().revision, scriptReach)
  expect(formOf(steps.state()).confirming).toEqual(scriptReach)
  steps.send({ type: 'page-chosen', page: 0 })
  expect(formOf(steps.state()).confirming).toBeNull()
})

test('an option picked keeps the reach being confirmed, as the form does today', () => {
  const steps = dialog(opened(), submitted({}))
  checked(steps, steps.state().revision, scriptReach)
  steps.send({ type: 'option-picked', key: 'boards', selection: ['b1'] })
  expect(formOf(steps.state()).confirming).toEqual(scriptReach)
  expect(formOf(steps.state()).selections).toEqual({ boards: ['b1'] })
})

test('a host check the role refuses toasts, and one that fails otherwise toasts nothing', () => {
  const steps = dialog(opened(), submitted({}))
  const asked = steps.state().revision
  steps.send({ type: 'hosts-check-failed', revision: asked, error: new EngineError('Not public', 400) })
  expect(steps.effects()).toHaveLength(1)
  steps.send({ type: 'hosts-check-failed', revision: asked, error: new EngineError('Only an owner', 403) })
  expect(steps.effects()[1]).toEqual({
    type: 'show-toast',
    toast: { title: "Can't add the source", description: 'Only an owner', kind: 'error' },
  })
})

test('a host check that answers after a setting changed adds nothing and asks nothing', () => {
  const steps = dialog(opened(), typed('label', ''), submitted({ label: '' }))
  const asked = steps.state().revision
  steps.send(typed('label', 'changed-after-submit'))
  checked(steps, asked, fixedReach, { label: '' })
  checked(steps, asked, scriptReach, { label: '' })
  steps.send({ type: 'hosts-check-failed', revision: asked, error: new EngineError('Only an owner', 403) })
  expect(formOf(steps.state()).confirming).toBeNull()
  expect(steps.effects()).toHaveLength(1)
})

test('a host check that answers after the dialog was closed adds nothing, while the closing form still shows', () => {
  const steps = dialog(opened(), submitted({}))
  const asked = steps.state().revision
  steps.send({ type: 'closed' })
  expect(steps.state().open).toBe(false)
  expect(formShown(steps.state())).toBe(true)
  checked(steps, asked, fixedReach)
  checked(steps, asked, scriptReach)
  expect(steps.effects()).toHaveLength(1)
  expect(formOf(steps.state()).confirming).toBeNull()
})

test('the form shown is the same slice after the dialog closes, and another after a setting is typed or a new form starts', () => {
  const steps = dialog(opened())
  const first = shownForm(steps.state())
  expect(first?.form).toBe(formOf(steps.state()))
  expect(shownForm(initialSourceForm)).toBeNull()

  steps.send({ type: 'closed' })
  expect(sameShownForm(first, shownForm(steps.state()))).toBe(true)

  steps.send({ type: 'setting-changed', key: 'team', value: 'Core' })
  expect(sameShownForm(first, shownForm(steps.state()))).toBe(false)

  const reopened = dialog(opened(), { type: 'closed' }, opened())
  expect(sameShownForm(first, shownForm(reopened.state()))).toBe(false)
  expect(sameShownForm(null, shownForm(dialog(opened(null)).state()))).toBe(true)
})

test('a host check that answers after Back to the connector list adds nothing, and the list shows', () => {
  const steps = dialog(opened(null), { type: 'connector-picked', connector: probe }, submitted({}))
  const asked = steps.state().revision
  steps.send({ type: 'back-pressed' })
  expect(formShown(steps.state())).toBe(false)
  checked(steps, asked, fixedReach)
  expect(steps.effects()).toHaveLength(1)
})

test('a host check that answers after Back to an earlier page or an option picked adds nothing', () => {
  const back = dialog(
    opened(null),
    { type: 'connector-picked', connector: twoPages },
    submitted({}),
    submitted({}),
  )
  const asked = back.state().revision
  back.send({ type: 'page-chosen', page: 0 })
  checked(back, asked, fixedReach)
  expect(back.effects()).toHaveLength(1)

  const picked = dialog(opened(), submitted({ boards: ALL }))
  const pickedAt = picked.state().revision
  picked.send({ type: 'option-picked', key: 'boards', selection: ['b1'] })
  checked(picked, pickedAt, fixedReach, { boards: ALL })
  expect(picked.effects()).toHaveLength(1)
})

test('the name, refresh and streams leave a host check standing', () => {
  const steps = dialog(opened(), submitted({}))
  const asked = steps.state().revision
  steps.send({ type: 'name-typed', name: 'Later' }, { type: 'schedule-picked', schedule: '15' })
  checked(steps, asked, fixedReach)
  expect(steps.effects()[1]).toMatchObject({ call: { input: { name: 'Later', scheduleMinutes: 15 } } })
})

test('the dialog opens on the connector list, or on a fresh form for the connector it is opened with', () => {
  expect(dialog(opened(null)).state()).toMatchObject({ open: true, form: null })
  const steps = dialog(opened(), typed('team', 'alpha'), { type: 'closed' }, opened())
  expect(steps.state().open).toBe(true)
  expect(formOf(steps.state()).settings).toEqual({})
})

test('a saved source closes the dialog', () => {
  expect(dialog(opened(), { type: 'source-added' }).state().open).toBe(false)
})

test('a new form starts as a new form, so a call of the one before is not its own', () => {
  const steps = dialog(opened(null), { type: 'connector-picked', connector: probe })
  const first = steps.state().formId
  steps.send({ type: 'back-pressed' }, { type: 'connector-picked', connector: twoPages })
  expect(steps.state().formId).toBe(first + 1)
  const before = { isPending: true, variables: { formId: first } }
  expect(callPending(steps.state(), before)).toBe(false)
  expect(callPending(steps.state(), { ...before, variables: { formId: first + 1 } })).toBe(true)
})

test('hosts the picker confirmed are kept once each', () => {
  const steps = dialog(
    opened(),
    { type: 'picker-hosts-confirmed', hosts: ['a.test', 'b.test'] },
    { type: 'picker-hosts-confirmed', hosts: ['b.test', 'c.test'] },
  )
  expect(formOf(steps.state()).confirmedHosts).toEqual(['a.test', 'b.test', 'c.test'])
})

test('a saved source toasts with the name saved, a role refusal toasts, and any other refusal toasts nothing', () => {
  expect(saveToast({ saved: { ...added, name: 'Acme CRM' } })).toEqual({
    title: 'Added Acme CRM. First sync started.',
    kind: 'success',
  })
  expect(saveToast({ failed: new EngineError('Only an owner can add a source', 403) })).toEqual({
    title: "Can't add the source",
    description: 'Only an owner can add a source',
    kind: 'error',
  })
  expect(saveToast({ failed: new EngineError("Couldn't resolve api.example.com", 400) })).toBeNull()
})

const noOptions = {
  collapsed: () => null,
  picker: () => ({ load: undefined }),
  unusable: new Set<string>(),
} as unknown as Parameters<typeof sourceConfig>[1]

const filledForm = (...events: SourceFormEvent[]) => formOf(dialog(opened(withFields), ...events).state())

test('the config to save reads typed settings as their type and pickers as picked', () => {
  const form = filledForm(typed('team', 'alpha'), typed('tags', 'a\n b \n\n'), typed('board', 'b7'), {
    type: 'option-picked',
    key: 'boards',
    selection: ['x'],
  })
  expect(sourceConfig(form, noOptions)).toEqual({
    team: 'alpha',
    tags: ['a', 'b'],
    archived: true,
    ['board']: 'b7',
    boards: ['x'],
  })
  expect(typedSettings(form)).toEqual({ team: 'alpha', tags: ['a', 'b'], archived: true })
})

test('a picker with one option to choose saves that option', () => {
  const oneOption = { ...noOptions, collapsed: (key: string) => (key === 'board' ? { value: 'only' } : null) }
  expect(sourceConfig(filledForm(), oneOption as typeof noOptions).board).toBe('only')
})

test('a setting is filled once typed, a checkbox always, and a picker with nothing picked or listed is not', () => {
  const filled = (form: ChosenForm, key: string) => settingFilled(form, noOptions, key)
  expect(filled(filledForm(), 'team')).toBe(false)
  expect(filled(filledForm(typed('team', '  ')), 'team')).toBe(false)
  expect(filled(filledForm(typed('team', 'alpha')), 'team')).toBe(true)
  expect(filled(filledForm(), 'archived')).toBe(true)
  expect(filled(filledForm(), 'board')).toBe(false)
  expect(filled(filledForm(typed('board', 'b7')), 'board')).toBe(true)
  expect(filled(filledForm({ type: 'option-picked', key: 'boards', selection: [] }), 'boards')).toBe(false)
  expect(filled(filledForm(), 'boards')).toBe(true)
})

const saveCall = (formId: number, confirmedHosts: string[] = []) => ({
  formId,
  connector: 'probe',
  input: { ...added, confirmedHosts },
})

const hostsCall = (formId: number) => ({ formId, connector: 'probe', config: {} })

test("the form shows a save's refusal as not saved, naming an address sent unconfirmed, and a host check's as it came", () => {
  const state = dialog(opened()).state()
  const id = state.formId
  const none = { error: null }
  expect(formError(state, none, none)).toBeUndefined()
  expect(
    formError(state, { error: new EngineError('The probe refused it.', 400), variables: saveCall(id) }, none),
  ).toBe('Not saved: The probe refused it.')
  expect(
    formError(
      state,
      { error: new EngineError('No answer', 400), variables: saveCall(id, ['crm.acme.test']) },
      none,
    ),
  ).toBe("Not saved: No answer. The address isn't confirmed yet.")
  expect(
    formError(state, none, {
      error: new EngineError('crm.acme.test is not public', 400),
      variables: hostsCall(id),
    }),
  ).toBe('crm.acme.test is not public')
})

test("a role refusal shows nothing in the form, a save's refusal shows over a host check's, and a form before this one's shows nothing", () => {
  const state = dialog(opened()).state()
  const id = state.formId
  const refused = { error: new EngineError('Only an owner', 403), variables: saveCall(id) }
  expect(formError(state, refused, { error: null })).toBeUndefined()
  expect(
    formError(
      state,
      { error: new EngineError('Refused', 400), variables: saveCall(id) },
      { error: new EngineError('Later', 400), variables: hostsCall(id) },
    ),
  ).toBe('Not saved: Refused.')
  expect(
    formError(
      state,
      { error: new EngineError('Refused', 400), variables: saveCall(id - 1) },
      { error: new EngineError('Earlier', 400), variables: hostsCall(id - 1) },
    ),
  ).toBeUndefined()
})

test('a page is ready once its required settings are filled and usable, and its step is done with it', () => {
  const blank = formOf(dialog(opened(twoPages)).state())
  expect(pageReady(blank, noOptions)).toBe(false)
  expect(stepsDone(blank, noOptions)).toEqual([false])

  const typedTeam = formOf(dialog(opened(twoPages), typed('team', 'alpha')).state())
  expect(pageReady(typedTeam, noOptions)).toBe(true)
  expect(stepsDone(typedTeam, noOptions)).toEqual([true])
  expect(pageReady(typedTeam, { ...noOptions, unusable: new Set(['team']) })).toBe(false)

  const finish = formOf(dialog(opened(twoPages), typed('team', 'alpha'), submitted({})).state())
  expect(lastPage(finish)).toBe(true)
  expect(pageReady(finish, noOptions)).toBe(true)
})

const database: FormConnector = {
  ...probe,
  id: 'database',
  configFields: [
    { key: 'host', label: 'Host', type: 'string', required: true },
    { key: 'tables', label: 'Tables', type: 'tables', required: true },
    { key: 'cursors', label: 'Cursor columns', type: 'cursors' },
    { key: 'snapshotDays', label: 'Read in full every', type: 'snapshot-days' },
  ],
}

test("a database's tables start unticked, the source needs one, and ticking one doesn't change the settings the tables load with", () => {
  const blank = formOf(dialog(opened(database), typed('host', 'db.acme.test')).state())
  expect(blank.tables).toEqual([])
  expect(settingFilled(blank, noOptions, 'tables')).toBe(false)
  expect(pageReady(blank, noOptions)).toBe(false)

  const steps = dialog(opened(database), typed('host', 'db.acme.test'), {
    type: 'tables-picked',
    tables: ['public.orders', 'sales.lines'],
  })
  const picked = formOf(steps.state())
  expect(settingFilled(picked, noOptions, 'tables')).toBe(true)
  expect(pageReady(picked, noOptions)).toBe(true)
  expect(typedSettings(picked)).toEqual({ host: 'db.acme.test' })
  expect(sourceConfig(picked, noOptions)).toEqual({
    host: 'db.acme.test',
    tables: ['public.orders', 'sales.lines'],
    cursors: {},
    snapshotDays: {},
  })
  expect(steps.state().revision).toBe(
    dialog(opened(database), typed('host', 'db.acme.test')).state().revision,
  )
})

test("a ticked table's cursor column is picked and cleared, goes with the table unticked, and doesn't change the settings the tables load with", () => {
  const tables = { type: 'tables-picked' as const, tables: ['public.orders', 'public.events'] }
  const steps = dialog(
    opened(database),
    typed('host', 'db.acme.test'),
    tables,
    { type: 'cursor-picked', table: 'public.orders', cursor: 'updated_at' },
    { type: 'cursor-picked', table: 'public.events', cursor: 'id' },
    { type: 'cursor-picked', table: 'public.events', cursor: null },
  )
  const picked = formOf(steps.state())
  expect(typedSettings(picked)).toEqual({ host: 'db.acme.test' })
  expect(sourceConfig(picked, noOptions)).toEqual({
    host: 'db.acme.test',
    tables: ['public.orders', 'public.events'],
    cursors: { 'public.orders': 'updated_at' },
    snapshotDays: {},
  })
  expect(settingFilled(picked, noOptions, 'cursors')).toBe(true)

  const unticked = formOf(
    dialog(
      opened(database),
      tables,
      { type: 'cursor-picked', table: 'public.orders', cursor: 'updated_at' },
      {
        type: 'tables-picked',
        tables: ['public.events'],
      },
    ).state(),
  )
  expect(sourceConfig(unticked, noOptions)).toMatchObject({ tables: ['public.events'], cursors: {} })
})

test('how often a table is read in full is picked per table, stays for one without a cursor (a followed partitioned table), and goes with its cursor cleared or its table unticked', () => {
  const tables = { type: 'tables-picked' as const, tables: ['public.orders', 'public.events'] }
  const steps = dialog(
    opened(database),
    typed('host', 'db.acme.test'),
    tables,
    { type: 'cursor-picked', table: 'public.orders', cursor: 'updated_at' },
    { type: 'cursor-picked', table: 'public.events', cursor: 'id' },
    { type: 'snapshot-days-picked', table: 'public.orders', days: 30 },
    { type: 'snapshot-days-picked', table: 'public.events', days: 'off' },
  )
  const picked = formOf(steps.state())
  expect(typedSettings(picked)).toEqual({ host: 'db.acme.test' })
  expect(sourceConfig(picked, noOptions)).toMatchObject({
    snapshotDays: { 'public.orders': 30, 'public.events': 'off' },
  })
  expect(settingFilled(picked, noOptions, 'snapshotDays')).toBe(true)

  const cleared = dialog(
    opened(database),
    tables,
    { type: 'cursor-picked', table: 'public.orders', cursor: 'updated_at' },
    { type: 'cursor-picked', table: 'public.events', cursor: 'id' },
    { type: 'snapshot-days-picked', table: 'public.orders', days: 30 },
    { type: 'snapshot-days-picked', table: 'public.events', days: 'off' },
    { type: 'cursor-picked', table: 'public.orders', cursor: null },
    { type: 'tables-picked', tables: ['public.orders'] },
  )
  expect(sourceConfig(formOf(cleared.state()), noOptions)).toMatchObject({ snapshotDays: {} })

  const withoutCursor = dialog(
    opened(database),
    tables,
    { type: 'snapshot-days-picked', table: 'public.events', days: 30 },
    { type: 'tables-picked', tables: ['public.orders', 'public.events', 'public.customers'] },
  )
  expect(sourceConfig(formOf(withoutCursor.state()), noOptions)).toMatchObject({
    snapshotDays: { 'public.events': 30 },
  })
})

const postgresForm: FormConnector = {
  ...probe,
  id: 'postgres',
  connectionString: 'postgres',
  hasTest: true,
  configFields: [
    { key: 'host', label: 'Host', type: 'string', required: true },
    { key: 'port', label: 'Port', type: 'number', required: true },
    { key: 'database', label: 'Database', type: 'string', required: true },
    { key: 'user', label: 'User', type: 'string', required: true },
    { key: 'password', label: 'Password', type: 'secret', required: true },
    {
      key: 'tls',
      label: 'TLS',
      type: 'choice',
      choices: [
        { value: 'verified', label: 'Verified' },
        { value: 'unverified', label: 'Encrypted, not verified', description: 'Not checked.' },
        { value: 'off', label: 'Off', localOnly: { hostKey: 'host', defaultForLocalHost: true } },
      ],
    },
    { key: 'caFile', label: 'CA file', type: 'path', shownFor: { key: 'tls', value: 'verified' } },
  ],
}

const pasted = (text: string): SourceFormEvent => ({ type: 'connection-string-pasted', text })

test('a pasted connection string fills the fields it gives, the password included, and says what it left out', () => {
  const steps = dialog(
    opened(postgresForm),
    typed('host', 'old.example.com'),
    pasted('postgres://etlo:pw%2F1@db.example.com:5433/shop?application_name=psql'),
  )
  const form = formOf(steps.state())
  expect(form.settings).toEqual({
    host: 'db.example.com',
    port: '5433',
    database: 'shop',
    user: 'etlo',
    password: 'pw/1',
  })
  expect(form.paste).toEqual({ status: 'filled', ignored: ['application_name'] })
})

test("a pasted connection string's sslmode picks a TLS setting, and one left out keeps the setting as it was", () => {
  const verified = dialog(opened(postgresForm), pasted('postgres://u@db.example.com/shop?sslmode=require'))
  expect(formOf(verified.state()).settings.tls).toBe('verified')
  const local = dialog(opened(postgresForm), pasted('postgres://u@localhost/shop?sslmode=disable'))
  expect(formOf(local.state()).settings.tls).toBe('off')
  const remote = dialog(opened(postgresForm), pasted('postgres://u@db.example.com/shop?sslmode=disable'))
  expect(formOf(remote.state()).settings.tls).toBe('verified')
  const unset = dialog(
    opened(postgresForm),
    typed('tls', 'unverified'),
    pasted('postgres://u@db.example.com/shop'),
  )
  expect(formOf(unset.state()).settings.tls).toBe('unverified')
})

test('TLS off is offered only for a database on this computer, and a host moved elsewhere takes the first choice', () => {
  const steps = dialog(opened(postgresForm), typed('host', 'localhost'), typed('tls', 'off'))
  const tlsField = postgresForm.configFields.find((field) => field.key === 'tls')!
  const offered = () => offeredChoices(formOf(steps.state()), tlsField).map((choice) => choice.value)
  expect(offered()).toEqual(['verified', 'unverified', 'off'])
  expect(typedSettings(formOf(steps.state()))).toMatchObject({ tls: 'off' })
  expect(chosenOption(formOf(steps.state()), tlsField)?.label).toBe('Off')

  steps.send(typed('host', 'db.example.com'))
  expect(offered()).toEqual(['verified', 'unverified'])
  expect(typedSettings(formOf(steps.state()))).toMatchObject({ tls: 'verified', caFile: '' })
})

test('a database on this computer is reached with TLS off until another setting is chosen, and one elsewhere verified', () => {
  const tlsField = postgresForm.configFields.find((field) => field.key === 'tls')!
  const local = dialog(opened(postgresForm), pasted('postgres://u:pw@localhost:5432/shop'))
  expect(typedSettings(formOf(local.state()))).toMatchObject({ tls: 'off' })
  expect(chosenOption(formOf(local.state()), tlsField)?.label).toBe('Off')
  local.send(typed('tls', 'verified'))
  expect(typedSettings(formOf(local.state()))).toMatchObject({ tls: 'verified' })
  const remote = dialog(opened(postgresForm), typed('host', 'db.example.com'))
  expect(typedSettings(formOf(remote.state()))).toMatchObject({ tls: 'verified' })
})

test('a connection string the parser refuses fills nothing and says why', () => {
  const steps = dialog(
    opened(postgresForm),
    typed('host', 'kept.example.com'),
    pasted('host=h sslrootcert=/ca.pem'),
  )
  const form = formOf(steps.state())
  expect(form.settings).toEqual({ host: 'kept.example.com' })
  expect(form.paste).toMatchObject({ status: 'refused', message: expect.stringContaining('sslrootcert') })
})

test('a field shown only for one choice is on the page, required and in the config only once that choice is picked', () => {
  const reach: FormConnector = {
    ...probe,
    configFields: [
      {
        key: 'via',
        label: 'Connect',
        type: 'choice',
        choices: [
          { value: 'direct', label: 'Directly' },
          { value: 'tunnel', label: 'Through an SSH tunnel' },
        ],
      },
      {
        key: 'bastion',
        label: 'Bastion',
        type: 'string',
        required: true,
        shownFor: { key: 'via', value: 'tunnel' },
      },
    ],
  }
  const steps = dialog(opened(reach), typed('bastion', 'kept-while-hidden'))
  const keys = () => formPages(formOf(steps.state()))[0]?.fields.map((field) => field.key)
  expect(keys()).toEqual(['via'])
  expect(typedSettings(formOf(steps.state()))).toEqual({ via: 'direct' })
  expect(pageReady(formOf(steps.state()), noOptions)).toBe(true)

  steps.send(typed('via', 'tunnel'), typed('bastion', ''))
  expect(keys()).toEqual(['via', 'bastion'])
  expect(pageReady(formOf(steps.state()), noOptions)).toBe(false)
  steps.send(typed('bastion', 'bastion.example.com'))
  expect(typedSettings(formOf(steps.state()))).toEqual({ via: 'tunnel', bastion: 'bastion.example.com' })
})

describe('the statements logical replication runs', () => {
  const replicating: FormConnector = {
    ...probe,
    sourceRead: { key: 'changes', value: 'replication', databaseBy: ['database'] },
    configFields: [
      {
        key: 'changes',
        label: 'How changes are read',
        type: 'choice',
        choices: [
          { value: 'query', label: 'By query' },
          { value: 'replication', label: 'By logical replication' },
        ],
      },
    ],
  }
  const names = { slot: 'etlo_a1', publication: 'etlo_a1' }

  test('are asked for only once logical replication is chosen, and the source is ready to add only once they are approved', () => {
    const steps = dialog(opened(replicating))
    expect(replicationWanted(formOf(steps.state()))).toBe(false)
    expect(pageReady(formOf(steps.state()), noOptions)).toBe(true)

    steps.send(typed('changes', 'replication'))
    expect(replicationWanted(formOf(steps.state()))).toBe(true)
    expect(pageReady(formOf(steps.state()), noOptions)).toBe(false)
    steps.send({ type: 'statements-approved', names })
    expect(pageReady(formOf(steps.state()), noOptions)).toBe(true)
    steps.send({ type: 'statements-withdrawn' })
    expect(pageReady(formOf(steps.state()), noOptions)).toBe(false)
  })

  test('approved, go with the source added, and the checks after name the slot and publication that were shown', () => {
    const steps = dialog(opened(replicating), typed('changes', 'replication'))
    expect(replicationDraft(formOf(steps.state()))).toEqual({})
    steps.send({ type: 'statements-approved', names })
    expect(replicationDraft(formOf(steps.state()))).toEqual({ replicationNames: names })
    const config = { changes: 'replication' }
    steps.send(submitted(config))
    checked(steps, steps.state().revision, fixedReach, config)
    expect(steps.effects()).toContainEqual({
      type: 'add-source',
      call: expect.objectContaining({ input: expect.objectContaining({ approvedReplication: names }) }),
    })
  })

  test('approved, are not sent once another way of reading changes is chosen', () => {
    const steps = dialog(opened(replicating), typed('changes', 'replication'))
    steps.send({ type: 'statements-approved', names }, typed('changes', 'query'))
    const config = { changes: 'query' }
    steps.send(submitted(config))
    checked(steps, steps.state().revision, fixedReach, config)
    const add = steps.effects().find((effect) => effect.type === 'add-source')
    expect(add?.type === 'add-source' && add.call.input).not.toHaveProperty('approvedReplication')
    expect(replicationDraft(formOf(steps.state()))).toEqual({})
  })
})

describe('the connection test shown', () => {
  const input = { connector: 'postgres', config: { host: 'db' }, confirmedHosts: ['db:5432'] }
  const passed: ConnectionTest = {
    status: 'passed',
    passed: [{ stage: 'name', message: 'Found db' }],
    notes: [],
  }
  const call = (over: Partial<Parameters<typeof connectionTestShown>[1]>) => ({
    isPending: false,
    error: null,
    data: undefined,
    variables: { formId: 1, input },
    ...over,
  })

  test('is the answer to a test of the settings as they are now', () => {
    expect(connectionTestShown({ formId: 1 }, call({ data: passed }), input)).toEqual({
      status: 'tested',
      test: passed,
    })
    expect(connectionTestShown({ formId: 1 }, call({ isPending: true }), input)).toEqual({
      status: 'testing',
    })
    expect(connectionTestShown({ formId: 1 }, call({ error: new Error('boom') }), input)).toEqual({
      status: 'failed',
      message: 'boom',
    })
  })

  test('is the answer to a test sent with a key just accepted on the trust screen, before the form holds it', () => {
    const accepting = { ...input, acceptedHostKeys: { 'bastion:22': FINGERPRINT } }
    expect(
      connectionTestShown(
        { formId: 1 },
        call({ isPending: true, variables: { formId: 1, input: accepting } }),
        input,
      ),
    ).toEqual({
      status: 'testing',
    })
    expect(
      connectionTestShown(
        { formId: 1 },
        call({ data: passed, variables: { formId: 1, input: accepting } }),
        accepting,
      ),
    ).toEqual({
      status: 'tested',
      test: passed,
    })
  })

  test("is nothing once a setting changed, or for another form's test", () => {
    const changed = { ...input, config: { host: 'other' } }
    expect(connectionTestShown({ formId: 1 }, call({ data: passed }), changed)).toEqual({
      status: 'untested',
    })
    expect(connectionTestShown({ formId: 2 }, call({ data: passed }), input)).toEqual({ status: 'untested' })
    expect(connectionTestShown({ formId: 1 }, call({ variables: undefined }), input)).toEqual({
      status: 'untested',
    })
  })
})

test('a connection test that passed confirms the address it reached, so the table picker loads; one that failed does not', () => {
  const failed = dialog(opened(postgresForm), {
    type: 'connection-tested',
    hosts: ['db.example.com:5432'],
    passed: false,
    acceptedHostKeys: {},
  })
  expect(formOf(failed.state()).confirmedHosts).toEqual([])
  const passed = dialog(opened(postgresForm), {
    type: 'connection-tested',
    hosts: ['db.example.com:5432'],
    passed: true,
    acceptedHostKeys: {},
  })
  expect(formOf(passed.state()).confirmedHosts).toEqual(['db.example.com:5432'])
})

const FINGERPRINT = 'SHA256:FetZb/HVnFxLBmVkffp/SZkPjwl8iIx5rMPEQpoPupQ'

const tunnelledForm: FormConnector = {
  ...postgresForm,
  configFields: [...postgresForm.configFields, ...TUNNEL_FIELDS],
}

test("a bastion's key accepted on the trust screen stays with the form, failed test or not, and goes with the source added", () => {
  const steps = dialog(opened(tunnelledForm), {
    type: 'connection-tested',
    hosts: ['db.internal:5432', 'bastion.example.com:22'],
    passed: false,
    acceptedHostKeys: { 'bastion.example.com:22': FINGERPRINT },
  })
  expect(formOf(steps.state()).acceptedHostKeys).toEqual({ 'bastion.example.com:22': FINGERPRINT })
  expect(formOf(steps.state()).confirmedHosts).toEqual([])
  steps.send(submitted({ host: 'db.internal' }))
  checked(steps, steps.state().revision, typedReach, { host: 'db.internal' })
  expect(steps.effects().at(-1)).toMatchObject({
    type: 'add-source',
    call: { input: { acceptedHostKeys: { 'bastion.example.com:22': FINGERPRINT } } },
  })
})

test('the sign-in fields of the tunnel show only while the tunnel and that way of signing in are picked', () => {
  const steps = dialog(opened(tunnelledForm), typed('sshSignIn', 'password'))
  const keys = () => formPages(formOf(steps.state())).flatMap((page) => page.fields.map((field) => field.key))
  expect(keys()).not.toContain('sshSignIn')
  expect(keys()).not.toContain('sshPassword')
  steps.send(typed('connect', 'ssh-tunnel'))
  expect(keys()).toContain('sshPassword')
  expect(keys()).not.toContain('sshKeyFile')
})

test('TLS off is offered for any host reached through an SSH tunnel', () => {
  const steps = dialog(opened(tunnelledForm), typed('host', 'db.internal'), typed('connect', 'ssh-tunnel'))
  const tlsField = tunnelledForm.configFields.find((field) => field.key === 'tls')!
  expect(offeredChoices(formOf(steps.state()), tlsField).map((choice) => choice.value)).toContain('off')
})

describe("the finish page's connection test", () => {
  const withTables: FormConnector = {
    ...postgresForm,
    sourceRead: { key: 'changes', value: 'replication', databaseBy: ['database'] },
    configFields: [
      ...postgresForm.configFields,
      { key: 'tables', label: 'Tables', type: 'tables', required: true },
      {
        key: 'changes',
        label: 'How changes are read',
        type: 'choice',
        choices: [
          { value: 'query', label: 'By query' },
          { value: 'replication', label: 'By logical replication' },
        ],
      },
    ],
  }
  const names = { slot: 'etlo_a1', publication: 'etlo_a1' }

  test('tests the settings as typed, with the hosts confirmed and typed once each, the keys accepted and the statements approved', () => {
    const steps = dialog(
      opened(withTables),
      typed('host', 'db.example.com'),
      typed('changes', 'replication'),
      { type: 'picker-hosts-confirmed', hosts: ['db.example.com:5432'] },
      {
        type: 'connection-tested',
        hosts: [],
        passed: false,
        acceptedHostKeys: { 'bastion:22': FINGERPRINT },
      },
      { type: 'statements-approved', names },
    )
    const draft = testDraft(formOf(steps.state()), noOptions, ['db.example.com:5432', 'bastion:22'])
    expect(draft).toMatchObject({
      connector: 'postgres',
      config: { host: 'db.example.com', changes: 'replication' },
      confirmedHosts: ['db.example.com:5432', 'bastion:22'],
      acceptedHostKeys: { 'bastion:22': FINGERPRINT },
      replicationNames: names,
    })
  })

  test('is ready once the typed hosts are read and there is one, and the statements once a table is ticked too', () => {
    const form = formOf(dialog(opened(withTables)).state())
    expect(testReady({ hosts: ['db.example.com:5432'], reading: false })).toBe(true)
    expect(testReady({ hosts: ['db.example.com:5432'], reading: true })).toBe(false)
    expect(testReady({ hosts: [], reading: false })).toBe(false)
    const reach = { hosts: ['db.example.com:5432'], reading: false }
    expect(statementsReady(form, reach)).toBe(false)
    const ticked = formOf(
      dialog(opened(withTables), { type: 'tables-picked', tables: ['public.orders'] }).state(),
    )
    expect(statementsReady(ticked, reach)).toBe(true)
  })

  test('shows the connection settings above the test and the table picker below it', () => {
    const [page] = formPages(formOf(dialog(opened(withTables)).state()))
    expect(connectionFieldsOf(page!).map((field) => field.key)).not.toContain('tables')
    expect(connectionFieldsOf(page!).map((field) => field.key)).toContain('host')
    expect(pickedFieldsOf(page!).map((field) => field.key)).toEqual(['tables'])
  })
})
