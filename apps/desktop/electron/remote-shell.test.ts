import { describe, expect, test } from 'bun:test'
import { DISCONNECT_URL, remoteNavigation, remoteWebPreferences } from './remote-shell'

describe('remoteNavigation', () => {
  const origin = 'http://mac-mini.tail1234.ts.net:4323'

  test('the engine origin stays, with or without a workspace prefix', () => {
    expect(remoteNavigation(`${origin}/`, origin)).toBe('stay')
    expect(remoteNavigation(`${origin}/w/team/?invitation=abc`, origin)).toBe('stay')
  })

  test('the disconnect sentinel closes the view', () => {
    expect(remoteNavigation(DISCONNECT_URL, origin)).toBe('disconnect')
  })

  test('an https link elsewhere goes to the browser', () => {
    expect(remoteNavigation('https://tailscale.com/download', origin)).toBe('browser')
  })

  test('another port, plain http elsewhere, files and other schemes are dropped', () => {
    expect(remoteNavigation('http://mac-mini.tail1234.ts.net:4324/', origin)).toBe('block')
    expect(remoteNavigation('http://example.com/', origin)).toBe('block')
    expect(remoteNavigation('file:///etc/passwd', origin)).toBe('block')
    expect(remoteNavigation('desktop-shell://other', origin)).toBe('block')
    expect(remoteNavigation('not a url', origin)).toBe('block')
  })
})

describe('remoteWebPreferences', () => {
  test('a remote page gets no preload, so neither the bridge nor the app’s IPC, and runs sandboxed', () => {
    const preferences = remoteWebPreferences('http://mac-mini.tail1234.ts.net:4323')
    expect(preferences.preload).toBeUndefined()
    expect(preferences).toEqual({
      partition: 'persist:remote-mac-mini.tail1234.ts.net-4323',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    })
  })

  test('each engine keeps its own cookies and page storage', () => {
    expect(remoteWebPreferences('https://etlo.example.com').partition).toBe('persist:remote-etlo.example.com')
  })
})
