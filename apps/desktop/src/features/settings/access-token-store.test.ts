import { expect, test } from 'bun:test'
import {
  canCreateAccessToken,
  createAccessTokenForm,
  createAccessTokenRevocation,
  setupToken,
} from '~/features/settings/access-token-store'
import type { CreatedAccessToken } from '~/lib/engine'

function created(id: string, token: string): CreatedAccessToken {
  return {
    id,
    name: 'Cursor',
    role: 'viewer',
    hint: token.slice(-4),
    creator: { kind: 'local', id: 'local', name: 'You' },
    createdAt: '2026-11-29T10:00:00.000Z',
    lastUsedAt: null,
    token,
  }
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve))

test('a blank name creates nothing', async () => {
  const form = createAccessTokenForm()
  form.editName('   ')
  expect(canCreateAccessToken(form.getSnapshot())).toBe(false)
  let called = false
  await form.submit(async () => {
    called = true
    return created('t1', 'etlo_mcp_x')
  })
  expect(called).toBe(false)
})

test('a created token is revealed once, fills the setups, and is gone once dismissed', async () => {
  const form = createAccessTokenForm()
  form.editName('  Cursor ')
  expect(setupToken(form.getSnapshot())).toEqual({ kind: 'placeholder' })
  let sentName = ''
  await form.submit(async (name) => {
    sentName = name
    return created('t1', 'etlo_mcp_secret')
  })
  expect(sentName).toBe('Cursor')
  expect(form.getSnapshot().name).toBe('')
  expect(setupToken(form.getSnapshot())).toEqual({ kind: 'revealed', token: 'etlo_mcp_secret' })

  form.dismiss()
  expect(form.getSnapshot().reveal).toEqual({ kind: 'hidden' })
  expect(JSON.stringify(form.getSnapshot())).not.toContain('etlo_mcp_secret')
})

test('a failed create keeps the name and reveals nothing', async () => {
  const form = createAccessTokenForm()
  form.editName('Cursor')
  const attempt = form.submit(() => Promise.reject(new Error('offline')))
  expect(attempt).rejects.toThrow('offline')
  await flush()
  expect(form.getSnapshot()).toEqual({ name: 'Cursor', reveal: { kind: 'hidden' } })
})

test('revoking the revealed token hides it; revoking another leaves it shown', async () => {
  const form = createAccessTokenForm()
  form.editName('Cursor')
  await form.submit(async () => created('t1', 'etlo_mcp_secret'))
  form.revoked('t2')
  expect(form.getSnapshot().reveal.kind).toBe('revealed')
  form.revoked('t1')
  expect(form.getSnapshot().reveal).toEqual({ kind: 'hidden' })
})

test('revocation confirmation closes on success and stays open on failure', async () => {
  const revocation = createAccessTokenRevocation()
  revocation.open()
  revocation.confirm(() => Promise.reject(new Error('nope')))
  await flush()
  expect(revocation.getSnapshot()).toBe(true)
  revocation.confirm(() => Promise.resolve())
  await flush()
  expect(revocation.getSnapshot()).toBe(false)
})
