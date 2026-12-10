import { expect, test } from 'bun:test'
import { ALL_OPTIONS, isAllOptions } from '@etlo/connector-sdk'
import {
  accountField,
  accountLocked,
  ALL,
  collapsedOption,
  credentialField,
  emptyOptions,
  isAll,
  lockedPickers,
  pickedValue,
  problemOf,
  settingDone,
} from './field-options'
import { doneSteps, type ConfigField, type Setup } from './setup-progress'

const fields: ConfigField[] = [
  { key: 'subdomain', label: 'Subdomain', type: 'string', required: true },
  { key: 'token', label: 'Token', type: 'secret', required: true },
  { key: 'workspace', label: 'Workspace', type: 'string', required: true, options: true },
  { key: 'repositories', label: 'Repositories', type: 'list', required: true, options: true },
  { key: 'start_date', label: 'Start date', type: 'string' },
]

const setup: Setup = {
  steps: [
    { title: 'Find your subdomain', fields: ['subdomain'] },
    { title: 'Create a token', url: 'https://example.com/tokens' },
    { title: 'Paste the token', fields: ['token'] },
    { title: 'Choose a workspace', fields: ['workspace'] },
  ],
  notes: [],
}

const filledWith = (keys: string[]) => (key: string) => keys.includes(key)

test("a list setting's All is the value the SDK reads as every option, ALL_OPTIONS", () => {
  expect(ALL).toEqual(ALL_OPTIONS)
  expect(isAll(ALL_OPTIONS)).toBe(true)
  expect(isAllOptions(ALL)).toBe(true)
})

test("a picker in a step is locked until the earlier steps' required settings are filled", () => {
  expect(lockedPickers(setup, fields, filledWith([]))).toEqual(new Set(['workspace', 'repositories']))
  expect(lockedPickers(setup, fields, filledWith(['subdomain']))).toEqual(
    new Set(['workspace', 'repositories']),
  )
  expect(lockedPickers(setup, fields, filledWith(['subdomain', 'token']))).toEqual(new Set())
})

test('a picker after the steps waits for every step, but not for an optional setting or another picker, which no option stream reads', () => {
  const later: Setup = { ...setup, steps: [...setup.steps, { title: 'Start', fields: ['start_date'] }] }
  expect(lockedPickers(later, fields, filledWith(['subdomain', 'token']))).toEqual(new Set())
})

test('without setup steps, a picker waits for the required settings above it and for every required secret, wherever it is shown, since its option stream may read any of them', () => {
  const locked = new Set(['workspace', 'repositories'])
  expect(lockedPickers(null, fields, filledWith(['subdomain']))).toEqual(locked)
  expect(lockedPickers(null, fields, filledWith(['token']))).toEqual(locked)
  expect(lockedPickers(null, fields, filledWith(['subdomain', 'token']))).toEqual(new Set())
  const secretLast = [fields[2]!, fields[0]!, fields[1]!]
  expect(lockedPickers(null, secretLast, filledWith(['subdomain']))).toEqual(new Set(['workspace']))
})

test("a refused credential shows under the last secret before the picker, or the picker's own place", () => {
  expect(credentialField(setup, fields, 'workspace')).toBe('token')
  expect(credentialField(null, fields, 'repositories')).toBe('token')
  const secretAfter: Setup = { steps: [{ title: 'Choose a workspace', fields: ['workspace'] }], notes: [] }
  expect(credentialField(secretAfter, fields, 'workspace')).toBeUndefined()
})

test('the account is read once every required setting without options is filled, since its stream may read any of them, pickers aside', () => {
  expect(accountLocked(fields, filledWith(['token']))).toBe(true)
  expect(accountLocked(fields, filledWith(['subdomain', 'token']))).toBe(false)
})

test('"Connected as" shows under the last secret the form shows, and nowhere without one', () => {
  expect(accountField(setup, fields)).toBe('token')
  const secrets: ConfigField[] = [
    { key: 'client_secret', label: 'Client secret', type: 'secret', required: true },
    ...fields,
  ]
  expect(accountField(setup, secrets)).toBe('client_secret')
  expect(accountField(null, fields.slice(0, 1))).toBeUndefined()
})

test('a single choice with one option, the whole list, collapses to it; a list never does', () => {
  const one = { status: 'loaded' as const, options: [{ value: 'acme', label: 'Acme' }], complete: true }
  const workspace = fields[2]!
  expect(collapsedOption(workspace, one)).toEqual({ value: 'acme', label: 'Acme' })
  expect(collapsedOption(workspace, { ...one, complete: false })).toBeNull()
  const two = { ...one, options: [...one.options, { value: 'beta', label: 'Beta' }] }
  expect(collapsedOption(workspace, two)).toBeNull()
  expect(collapsedOption(workspace, { status: 'failed', message: 'HTTP 404' })).toBeNull()
  expect(collapsedOption(workspace, undefined)).toBeNull()
  expect(collapsedOption(fields[3]!, one)).toBeNull()
})

test('a list is empty once the whole of it was seen and nothing was listed; a cut, failed or pending load is not', () => {
  const none = { status: 'loaded' as const, options: [], complete: true }
  expect(emptyOptions(none)).toBe(true)
  expect(emptyOptions({ ...none, complete: false })).toBe(false)
  expect(emptyOptions({ ...none, options: [{ value: 'acme/api', label: 'acme/api' }] })).toBe(false)
  expect(emptyOptions({ status: 'failed', message: 'HTTP 500' })).toBe(false)
  expect(emptyOptions(undefined)).toBe(false)
})

test('a list picker stores All unless a selection was made; a single choice stores its pick or the only option', () => {
  const [, , workspace, list] = fields
  expect(pickedValue(list!, { selection: undefined })).toEqual(ALL)
  expect(pickedValue(list!, { selection: ['acme/api', 'acme/private'] })).toEqual([
    'acme/api',
    'acme/private',
  ])
  const only = { value: 'acme', label: 'Acme' }
  expect(pickedValue(workspace!, { typed: '', collapsed: only })).toBe('acme')
  expect(pickedValue(workspace!, { typed: 'beta', collapsed: null })).toBe('beta')
  expect(pickedValue(workspace!, { typed: undefined, collapsed: null })).toBe('')
})

test("a step isn't done while its credential is refused or its picker locked, though both hold a value", () => {
  const everything = filledWith(['subdomain', 'token', 'workspace'])
  expect(doneSteps(setup.steps, settingDone(everything, new Set()))).toEqual([true, true, true, true])
  const refused = settingDone(everything, new Set(['token', 'workspace']))
  expect(doneSteps(setup.steps, refused)).toEqual([true, false, false, false])
})

test("a refused credential reads as what to check, with the API's masked answer beneath it", () => {
  const answer = 'HTTP 401 from https://api.example.com/user/repos: Bad credentials: ***'
  expect(problemOf({ status: 'refused', httpStatus: 401, message: answer })).toEqual({
    message: 'The API refused this credential (401). Check it and its permissions.',
    detail: answer,
  })
  expect(problemOf({ status: 'failed', message: 'HTTP 500 from https://api.example.com' })).toEqual({
    message: 'HTTP 500 from https://api.example.com',
  })
})

test('structured_list sub-field pickers follow their parent step for locking and credential attribution, and never lock the account', () => {
  const structured: ConfigField[] = [
    { key: 'token', label: 'Token', type: 'secret', required: true },
    {
      key: 'custom_reports',
      label: 'Custom reports',
      type: 'structured_list',
      required: true,
      itemLabel: 'Custom report',
      fields: [
        { key: 'name', label: 'Name', type: 'string', required: true },
        { key: 'metrics', label: 'Metrics', type: 'list', required: true, options: true },
      ],
    },
  ]
  expect(lockedPickers(null, structured, filledWith([]))).toEqual(new Set(['custom_reports.metrics']))
  expect(lockedPickers(null, structured, filledWith(['token']))).toEqual(new Set())
  expect(credentialField(null, structured, 'custom_reports.metrics')).toBe('token')
  expect(accountLocked(structured, filledWith(['token']))).toBe(false)
})
