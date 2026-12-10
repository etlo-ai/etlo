import { expect, test } from 'bun:test'
import type { ConnectionTest } from '~/lib/engine'
import { reducerTester } from '~/lib/reducer-tester'
import { replicationSave } from './compact-settings'
import {
  compactSettingsFor,
  compactSettingsReducer,
  keyAsked,
  readinessKeysOf,
  saveErrorShown,
  savePending,
  saveRequest,
  sendingCall,
  statementsOf,
  type CompactSettingsEffect,
  type CompactSettingsEvent,
  type SettingsSaveCall,
} from './compact-settings-reducer'

const hostKey = { host: '127.0.0.1:2222', fingerprint: 'SHA256:new', accepted: null }

const names = { publication: 'etlo_e85c82e193a3', slot: 'etlo_e85c82e193a3' }

const tunnelled = { host: 'db.internal', connect: 'ssh-tunnel', sshHost: '127.0.0.1', sshPort: 2222 }

const request = (config: Record<string, unknown> = {}) =>
  saveRequest({
    connector: { id: 'postgres', hasTest: true },
    source: 'scratch_pg',
    savedConfig: { host: 'db.internal', connect: 'direct' },
    changes: config,
    confirming: false,
    confirmedHosts: ['db.internal:5432'],
    replication: { status: 'ready', approval: { status: 'none' } },
    acceptedHostKeys: {},
  })

const DATABASE_BY = ['host', 'port', 'database', 'connect', 'sshHost', 'sshPort']

function form(...events: CompactSettingsEvent[]) {
  return reducerTester(compactSettingsReducer, compactSettingsFor(DATABASE_BY)).send(...events)
}

const keyShown: ConnectionTest = { status: 'key-to-accept', hostKey } as ConnectionTest

const passed: ConnectionTest = { status: 'passed' } as ConnectionTest

function onlyCall(effects: CompactSettingsEffect[], type: 'save' | 'test-edited'): SettingsSaveCall {
  const calls = effects.flatMap((effect) => (effect.type === type ? [effect.call] : []))
  expect(calls).toHaveLength(1)
  return calls[0]!
}

test('the replication statements start unapproved, and are approved and withdrawn', () => {
  expect(form().state().statements).toEqual({ status: 'not-approved' })
  const approved = form({ type: 'statements-approved', names, shown: 'for these settings' })
  expect(approved.state().statements).toEqual({ status: 'approved', names })
  approved.send({ type: 'statements-withdrawn' })
  expect(approved.state().statements).toEqual({ status: 'not-approved' })
})

test('a setting the approval is tied to, edited after the statements were approved, withdraws the approval', () => {
  for (const key of DATABASE_BY) {
    const edited = form(
      { type: 'statements-approved', names, shown: 'for these settings' },
      { type: 'settings-edited', key },
    )
    expect(edited.state().statements).toEqual({ status: 'not-approved' })
  }
})

test('statements ticked while the edited settings settle, shown for the settings as they were, approve nothing for the settings being saved', () => {
  const ticked = form(
    { type: 'settings-edited', key: 'database' },
    { type: 'statements-approved', names, shown: 'for settings since edited' },
  )

  expect(statementsOf(ticked.state())).toEqual({ status: 'not-approved' })
  expect(replicationSave('moved', statementsOf(ticked.state()))).toEqual({ status: 'waits for approval' })
})

test('a setting the approval is not tied to, edited after the statements were approved, keeps the approval', () => {
  const edited = form(
    { type: 'statements-approved', names, shown: 'for these settings' },
    { type: 'settings-edited', key: 'password' },
  )
  expect(edited.state().statements).toEqual({ status: 'approved', names })
})

test('a submit saves the settings as they were submitted', () => {
  const submitted = form({ type: 'submitted', request: request({ port: 5433 }) })
  const call = onlyCall(submitted.effects(), 'save')
  expect(call.changes).toEqual({ port: 5433 })
  expect(call.confirmedHosts).toEqual(['db.internal:5432'])
  expect(sendingCall(submitted.state().keyCheck, { isPending: true, variables: call })).toBe(call)
})

test("a save refused through a tunnel tests the edited settings for the bastion's key, and asks for it", () => {
  const submitted = form({ type: 'submitted', request: request(tunnelled) })
  const call = onlyCall(submitted.effects(), 'save')
  submitted.send({ type: 'save-refused', call })
  const testCall = onlyCall(submitted.effects(), 'test-edited')
  expect(testCall).toBe(call)
  expect(call.keyTest).toMatchObject({
    status: 'after a refusal',
    input: { connector: 'postgres', source: 'scratch_pg', config: tunnelled },
  })
  const refused = { error: new Error("127.0.0.1:2222 showed a key Etlo hasn't seen before"), variables: call }
  expect(sendingCall(submitted.state().keyCheck, { isPending: false, variables: call })).toBe(call)
  expect(saveErrorShown(submitted.state().keyCheck, refused)).toBeNull()

  submitted.send({ type: 'edited-tested', call, test: keyShown })
  expect(keyAsked(submitted.state().keyCheck)).toEqual(hostKey)
  expect(sendingCall(submitted.state().keyCheck, { isPending: false, variables: call })).toBeNull()
  expect(saveErrorShown(submitted.state().keyCheck, refused)).toBeNull()
})

test('the key accepted saves the same settings again with it', () => {
  const submitted = form({ type: 'submitted', request: request(tunnelled) })
  const call = onlyCall(submitted.effects(), 'save')
  submitted.send(
    { type: 'save-refused', call },
    { type: 'edited-tested', call, test: keyShown },
    { type: 'key-accepted', host: hostKey.host, fingerprint: hostKey.fingerprint },
  )
  const saves = submitted.effects().filter((effect) => effect.type === 'save')
  expect(saves).toHaveLength(2)
  expect(saves[1]!.call).toMatchObject({
    changes: tunnelled,
    acceptedHostKeys: { '127.0.0.1:2222': 'SHA256:new' },
    keyTest: { input: { acceptedHostKeys: { '127.0.0.1:2222': 'SHA256:new' } } },
  })
  expect(keyAsked(submitted.state().keyCheck)).toBeNull()
})

test('a save refused for another reason says that reason, whatever the test answers', () => {
  for (const ended of [{ type: 'edited-tested', test: passed }, { type: 'edited-test-failed' }] as const) {
    const submitted = form({ type: 'submitted', request: request(tunnelled) })
    const call = onlyCall(submitted.effects(), 'save')
    submitted.send({ type: 'save-refused', call }, { ...ended, call })
    expect(keyAsked(submitted.state().keyCheck)).toBeNull()
    const refused = { error: new Error('password authentication failed'), variables: call }
    expect(saveErrorShown(submitted.state().keyCheck, refused)).toBe(
      'Not saved: password authentication failed.',
    )
  }
})

test('a save refused for settings that reach no bastion is not followed by a test', () => {
  const submitted = form({ type: 'submitted', request: request({ port: 5433 }) })
  const call = onlyCall(submitted.effects(), 'save')
  expect(call.keyTest).toEqual({ status: 'none' })
  submitted.send({ type: 'save-refused', call })
  expect(submitted.effects().filter((effect) => effect.type === 'test-edited')).toEqual([])
})

test('a setting edited while the key is asked lets go of it', () => {
  const submitted = form({ type: 'submitted', request: request(tunnelled) })
  const call = onlyCall(submitted.effects(), 'save')
  submitted.send(
    { type: 'save-refused', call },
    { type: 'edited-tested', call, test: keyShown },
    { type: 'settings-edited', key: 'password' },
  )
  expect(keyAsked(submitted.state().keyCheck)).toBeNull()
})

test('a setting edited lets go of what the last save answered', () => {
  const edited = form({ type: 'settings-edited', key: 'password' })
  expect(edited.effects()).toEqual([{ type: 'reset-save' }])
})

test('the save waits while a save or a key test is out, the hosts are read, or the statements await approval', () => {
  const ready = { status: 'ready', approval: { status: 'none' } } as const
  const call = onlyCall(form({ type: 'submitted', request: request() }).effects(), 'save')
  expect(savePending(null, false, ready)).toBe(false)
  expect(savePending(call, false, ready)).toBe(true)
  expect(savePending(null, true, ready)).toBe(true)
  expect(savePending(null, false, { status: 'waits for approval' })).toBe(true)
})

test("a test's answer for a save before the last one asks nothing", () => {
  const first = form({ type: 'submitted', request: request(tunnelled) })
  const call = onlyCall(first.effects(), 'save')
  first.send({ type: 'save-refused', call }, { type: 'submitted', request: request({ port: 5433 }) })
  first.send({ type: 'edited-tested', call, test: keyShown })
  expect(keyAsked(first.state().keyCheck)).toBeNull()
})

test('a key test is made only for a saved source of a connector with a test, reached through a tunnel', () => {
  const base = {
    connector: { id: 'postgres', hasTest: true },
    source: 'scratch_pg',
    savedConfig: { connect: 'ssh-tunnel', sshHost: '127.0.0.1' },
    changes: { port: 5433 },
    confirming: false,
    confirmedHosts: [],
    replication: { status: 'ready', approval: { status: 'approved', names } } as const,
    acceptedHostKeys: {},
  }
  const none = { status: 'none' } as const
  expect(saveRequest(base).keyTest).toMatchObject({ input: { config: { port: 5433 } } })
  expect(saveRequest({ ...base, source: undefined }).keyTest).toEqual(none)
  expect(saveRequest({ ...base, connector: { id: 'postgres', hasTest: false } }).keyTest).toEqual(none)
  expect(saveRequest({ ...base, changes: { connect: 'direct' } }).keyTest).toEqual(none)
})

test('a save sends the approval only once the statements are approved for it', () => {
  const base = {
    connector: { id: 'postgres', hasTest: true },
    source: 'scratch_pg',
    savedConfig: { changes: 'query' },
    changes: { changes: 'replication' },
    confirming: false,
    confirmedHosts: [],
    acceptedHostKeys: {},
  }
  const approval = { status: 'approved', names } as const
  expect(saveRequest({ ...base, replication: { status: 'ready', approval } }).approval).toEqual(approval)
  expect(saveRequest({ ...base, replication: { status: 'waits for approval' } }).approval).toEqual({
    status: 'none',
  })
})

test("a new bastion's key the statements' check stopped at is accepted before the statements are approved, and goes with the check and the save", () => {
  const moved = form(
    { type: 'settings-edited', key: 'sshHost' },
    { type: 'readiness-key-accepted', host: hostKey.host, fingerprint: hostKey.fingerprint },
  )
  const accepted = { '127.0.0.1:2222': 'SHA256:new' }
  expect(readinessKeysOf(moved.state())).toEqual(accepted)
  expect(statementsOf(moved.state())).toEqual({ status: 'not-approved' })

  moved.send({ type: 'statements-approved', names, shown: 'for these settings' })
  const sent = saveRequest({
    connector: { id: 'postgres', hasTest: true },
    source: 'scratch_pg',
    savedConfig: { host: 'db.internal', connect: 'direct', changes: 'replication' },
    changes: tunnelled,
    confirming: true,
    confirmedHosts: ['db.internal:5432', '127.0.0.1:2222'],
    replication: replicationSave('moved', statementsOf(moved.state())),
    acceptedHostKeys: readinessKeysOf(moved.state()),
  })
  moved.send({ type: 'submitted', request: sent })

  expect(onlyCall(moved.effects(), 'save')).toMatchObject({
    changes: tunnelled,
    approval: { status: 'approved', names },
    acceptedHostKeys: accepted,
    keyTest: { input: { acceptedHostKeys: accepted } },
  })
})

test("a bastion's key accepted for the statements' check stays when a setting is edited after it, and only the approval goes", () => {
  const edited = form(
    { type: 'readiness-key-accepted', host: hostKey.host, fingerprint: hostKey.fingerprint },
    { type: 'statements-approved', names, shown: 'for these settings' },
    { type: 'settings-edited', key: 'sshPort' },
  )
  expect(readinessKeysOf(edited.state())).toEqual({ '127.0.0.1:2222': 'SHA256:new' })
  expect(statementsOf(edited.state())).toEqual({ status: 'not-approved' })
})
