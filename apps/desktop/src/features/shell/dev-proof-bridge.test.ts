import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, createElement } from 'react'
import {
  installDevProofBridge,
  sanitizeProofUrl,
  settingsSectionInUrl,
} from '~/features/shell/dev-proof-bridge'
import { reportToShell, shellSnapshot } from '~/features/shell/shell'
import type { WorkspaceView } from '~/hooks/workspace-view'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ConnectionStringField } = await import('~/features/data/database/connection-string-field')

function setUrl(url: string) {
  const happy = (window as unknown as { happyDOM?: { setURL: (next: string) => void } }).happyDOM
  if (happy) happy.setURL(url)
  else window.history.replaceState(null, '', url)
}

let cleanup: (() => void) | undefined

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
  setUrl('http://localhost/')
})

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  reportToShell({ type: 'workspace-closed' })
  setUrl('http://localhost/')
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

test('settingsSectionInUrl accepts known sections and ignores unknown values', () => {
  expect(settingsSectionInUrl('?settings=agent')).toBe('agent')
  expect(settingsSectionInUrl('?view=data&settings=mcp-server')).toBe('mcp-server')
  expect(settingsSectionInUrl('?settings=bogus')).toBeUndefined()
  expect(settingsSectionInUrl('')).toBeUndefined()
})

test('sanitizeProofUrl redacts invitation and token query parameters', () => {
  expect(sanitizeProofUrl('http://localhost:5173/?invitation=secret-id&view=data')).toBe(
    'http://localhost:5173/?invitation=%5Bredacted%5D&view=data',
  )
  expect(sanitizeProofUrl('http://localhost:5173/?token=abc')).toBe(
    'http://localhost:5173/?token=%5Bredacted%5D',
  )
})

test('installDevProofBridge exposes navigation, shell controls, state, does not mutate shell on mount, and cleans up', () => {
  const navigated: WorkspaceView[] = []
  const queryClient = new QueryClient()
  setUrl('http://localhost/?settings=agent')
  let current: WorkspaceView | undefined = { kind: 'data' }
  cleanup = installDevProofBridge({
    queryClient,
    navigate: (view) => {
      current = view
      navigated.push(view)
    },
    readView: () => current,
  })

  const bridge = window.__etlo
  expect(bridge?.kind).toBe('app')
  if (bridge?.kind !== 'app') throw new Error('Expected app bridge')
  expect(shellSnapshot().settingsSection).toBeUndefined()
  expect(bridge.state().view).toEqual({ kind: 'data' })

  bridge.go({ kind: 'connectors' })
  expect(navigated).toEqual([{ kind: 'connectors' }])

  bridge.openSettings('appearance')
  expect(shellSnapshot().settingsSection).toBe('appearance')

  bridge.closeSettings()
  expect(shellSnapshot().settingsSection).toBeUndefined()

  bridge.openSearch()
  expect(shellSnapshot().searchOpen).toBe(true)

  bridge.closeSearch()
  expect(shellSnapshot().searchOpen).toBe(false)

  cleanup()
  cleanup = undefined
  expect(window.__etlo).toBeUndefined()
})

test('installDevProofBridge exposes UI SDK snapshot, act, query, and checkPattern', async () => {
  const queryClient = new QueryClient()
  cleanup = installDevProofBridge({
    queryClient,
    navigate: () => {},
    readView: () => ({ kind: 'data' }),
  })
  expect(Array.isArray(await window.__etlo?.snapshot())).toBe(true)
  expect(await window.__etlo?.checkPattern('#missing-widget', 'tabs')).toEqual({
    ok: false,
    error: 'No element matched selector "#missing-widget"',
  })
})

test('settled rejects when queries or boot remain pending past the deadline', async () => {
  const queryClient = new QueryClient()
  cleanup = installDevProofBridge({
    queryClient,
    navigate: () => {},
    readView: () => ({ kind: 'data' }),
  })
  await expect(window.__etlo?.settled(30)).rejects.toThrow('Timed out after 30ms waiting for app to settle')
})

test('snapshot redacts credentials typed into ConnectionStringField', async () => {
  const queryClient = new QueryClient()
  cleanup = installDevProofBridge({
    queryClient,
    navigate: () => {},
    readView: () => ({ kind: 'data' }),
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    act(() => {
      root.render(createElement(ConnectionStringField, { paste: { status: 'none' }, onPaste: () => {} }))
    })
    const input = container.querySelector<HTMLInputElement>('#connection-string')
    expect(input).not.toBeNull()
    const secret = 's3cr3t-pg-pass'
    const uri = `postgres://alice:${secret}@db.example.com:5432/prod`
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, uri)
      input?.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    const snapshot = await window.__etlo?.snapshot()
    const field = snapshot?.find((entry) => entry.label === 'Connection string')
    expect(field).toBeDefined()
    expect(JSON.stringify(snapshot)).not.toContain(secret)
    const queried = await window.__etlo?.query({ text: 'Fill in' })
    expect(queried).not.toEqual({})
    expect(JSON.stringify(queried)).toContain('Fill in')
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})
