import { expect, test } from 'bun:test'
import type { ConfigField } from './setup-progress'
import { hostSettings, notSavedLine, typedHostsOf } from './typed-hosts'

const fields: ConfigField[] = [
  { key: 'url', label: 'Address', type: 'string', required: true },
  { key: 'key', label: 'API key', type: 'secret', required: true },
]

test('the hosts a source reaches are read without its secrets: no host is built from one, and the read’s cache key holds none', () => {
  expect(hostSettings(fields, { url: 'http://127.0.0.1:47821', key: 'K3Y' })).toEqual({
    url: 'http://127.0.0.1:47821',
  })
})

test('only the typed hosts are shown and confirmed; a fixed host needs no confirming', () => {
  const reach = {
    hosts: [
      { host: 'api.example.com', kind: 'fixed' as const, name: 'api.example.com' },
      { host: 'localhost', kind: 'typed' as const, name: 'localhost' },
    ],
    scriptHosts: [],
    posts: [],
  }
  expect(typedHostsOf(reach)).toEqual(['localhost'])
  expect(typedHostsOf(undefined)).toEqual([])
})

test('a host typed with its port is shown and confirmed as one address, the port included', () => {
  const reach = {
    hosts: [{ host: 'db.acme.io', kind: 'typed' as const, port: 5432, name: 'db.acme.io:5432' }],
    scriptHosts: [],
    posts: [],
  }
  expect(typedHostsOf(reach)).toEqual(['db.acme.io:5432'])
})

test("a save refused by its connection test says nothing was saved, and the address isn't confirmed when it was new", () => {
  const error = 'HTTP 401 from localhost: Invalid API key.'
  expect(notSavedLine(error, { confirming: true })).toBe(
    "Not saved: HTTP 401 from localhost: Invalid API key. The address isn't confirmed yet.",
  )
  expect(notSavedLine(error, { confirming: false })).toBe(
    'Not saved: HTTP 401 from localhost: Invalid API key.',
  )
})
