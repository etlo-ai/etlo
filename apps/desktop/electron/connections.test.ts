import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectionStore, normalizeConnectionUrl } from './connections'

describe('normalizeConnectionUrl', () => {
  test('lower-cases the host and drops the trailing slash, query and fragment', () => {
    expect(normalizeConnectionUrl(' HTTP://Mac-Mini.Tail1234.TS.NET:4323/?x=1#top ')).toBe(
      'http://mac-mini.tail1234.ts.net:4323',
    )
    expect(normalizeConnectionUrl('https://engine.example.com/w/team/')).toBe(
      'https://engine.example.com/w/team',
    )
  })

  test('keeps the path case, which names a workspace', () => {
    expect(normalizeConnectionUrl('http://host:4323/w/Team')).toBe('http://host:4323/w/Team')
  })

  test('a bare host:port is taken as http', () => {
    expect(normalizeConnectionUrl('mac-mini:4323')).toBe('http://mac-mini:4323')
    expect(normalizeConnectionUrl('192.168.1.20:4323/')).toBe('http://192.168.1.20:4323')
  })

  test('refuses anything but http(s), credentials in the URL, and non-URLs', () => {
    expect(() => normalizeConnectionUrl('ftp://host')).toThrow('must start with http:// or https://')
    expect(() => normalizeConnectionUrl('http://user:pw@host')).toThrow('user name or password')
    expect(() => normalizeConnectionUrl('')).toThrow('is not an address')
    expect(() => normalizeConnectionUrl('http://')).toThrow('is not an address')
  })
})

describe('ConnectionStore', () => {
  let dir: string
  let path: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'connections-'))
    path = join(dir, 'connections.json')
  })

  afterEach(() => {
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  test('starts empty without a file', () => {
    expect(new ConnectionStore(path).list()).toEqual([])
  })

  test('add stores the normalized url with the host as name and persists it', () => {
    const store = new ConnectionStore(path)
    store.add('HTTP://Mac-Mini.tail1234.ts.net:4323/')
    const [connection] = new ConnectionStore(path).list()
    expect(connection).toBeDefined()
    expect(connection!.url).toBe('http://mac-mini.tail1234.ts.net:4323')
    expect(connection!.name).toBe('mac-mini.tail1234.ts.net')
    expect(Date.parse(connection!.lastUsed)).not.toBeNaN()
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(1)
  })

  test('adding the same address twice keeps one entry; list is most recent first', () => {
    const store = new ConnectionStore(path)
    try {
      setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      store.add('http://a:4323')
      setSystemTime(new Date('2026-01-01T00:00:01.000Z'))
      store.add('http://b:4323')
      setSystemTime(new Date('2026-01-01T00:00:02.000Z'))
      store.add('http://A:4323/')
    } finally {
      setSystemTime()
    }
    expect(store.list().map((connection) => connection.url)).toEqual(['http://a:4323', 'http://b:4323'])
  })

  test('remove drops the entry by normalized url', () => {
    const store = new ConnectionStore(path)
    store.add('http://a:4323')
    store.remove('http://A:4323/')
    expect(store.list()).toEqual([])
  })

  test('an unreadable file counts as empty, says so, and is replaced on the next write', () => {
    const warn = spyOn(console, 'error').mockImplementation(() => {})
    writeFileSync(path, '{not json')
    const store = new ConnectionStore(path)
    expect(store.list()).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Ignoring ${path}`))
    store.add('http://a:4323')
    expect(store.list()).toHaveLength(1)
  })

  test('entries without the three fields are dropped', () => {
    writeFileSync(path, JSON.stringify({ version: 1, connections: [{ url: 'http://a' }, 42] }))
    expect(new ConnectionStore(path).list()).toEqual([])
  })
})
