import { describe, expect, test } from 'bun:test'
import { noDial } from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec } from './interpreter.ts'
import { hostAllowed, hostNames, resolveHosts, type HostRule } from './hosts.ts'

const fetchGuardedByHosts = (allowed: HostRule[]) =>
  ((url: string, init?: RequestInit) => {
    if (!hostAllowed(allowed, new URL(url).hostname)) throw new Error(`refused ${url}`)
    return fetch(url, init)
  }) as typeof fetch

describe('resolveHosts', () => {
  test('a subdomain on a fixed domain resolves to that one host, needing no confirmation', async () => {
    const allowed = await resolveHosts(['{{ config.subdomain }}.zendesk.com'], { subdomain: 'Acme' })
    expect(allowed).toEqual([{ host: 'acme.zendesk.com', kind: 'subdomain' }])
    expect(hostAllowed(allowed, 'acme.zendesk.com')).toBe(true)
    expect(hostAllowed(allowed, 'other.zendesk.com')).toBe(false)
    expect(hostAllowed(allowed, 'api.acme.zendesk.com')).toBe(false)
  })

  test('a region inside a fixed domain resolves under it; a value that leaves the domain is refused', async () => {
    const hosts = ['api.{{ config.region }}.nylas.com']
    expect(await resolveHosts(hosts, { region: 'eu' })).toEqual([
      { host: 'api.eu.nylas.com', kind: 'subdomain' },
    ])
    for (const region of ['evil.com#', 'evil.com/x', 'a@evil.com', '', 'x y']) {
      await expect(resolveHosts(hosts, { region })).rejects.toThrow('hosts[0]')
    }
    await expect(resolveHosts(['{{ config.sub }}.zendesk.com'], { sub: 'evil.com?' })).rejects.toThrow(
      "isn't a host",
    )
  })

  test('a host typed in full comes from a bare host or a URL, and is marked for the user to confirm', async () => {
    const hosts = ['{{ config.url }}']
    expect(await resolveHosts(hosts, { url: 'https://Grafana.Acme.io:3000/' })).toEqual([
      { host: 'grafana.acme.io', kind: 'typed' },
    ])
    expect(await resolveHosts(hosts, { url: 'localhost:5678' })).toEqual([
      { host: 'localhost', kind: 'typed' },
    ])
    expect(await resolveHosts(['api.{{ config.site }}'], { site: 'datadoghq.eu' })).toEqual([
      { host: 'api.datadoghq.eu', kind: 'typed' },
    ])
    for (const url of ['ftp://files.acme.io', 'https://user:pw@acme.io', 'acme.io/api']) {
      await expect(resolveHosts(hosts, { url })).rejects.toThrow("isn't a host")
    }
  })

  test('a setting pair gives a host and a port, typed as one address named with its port', async () => {
    const hosts = ['{{ config.host }}:{{ config.port }}']
    const allowed = await resolveHosts(hosts, { host: 'DB.Acme.io.', port: 5432 })
    expect(allowed).toEqual([{ host: 'db.acme.io', kind: 'typed', port: 5432 }])
    expect(hostNames(allowed)).toEqual(['db.acme.io:5432'])
    expect(hostNames(await resolveHosts(hosts, { host: '::1', port: '6543' }))).toEqual(['[::1]:6543'])
    expect(hostNames(await resolveHosts(hosts, { host: '[fe80::1]', port: 5432 }))).toEqual([
      '[fe80::1]:5432',
    ])
    expect(hostAllowed(allowed, 'db.acme.io')).toBe(false)
    const refused = [
      { host: 'db.acme.io:5433', port: 5432 },
      { host: 'postgres://db.acme.io', port: 5432 },
      { host: 'db.acme.io/x', port: 5432 },
      { host: 'db.acme.io', port: 0 },
      { host: 'db.acme.io', port: 70_000 },
      { host: 'db.acme.io', port: '54x' },
    ]
    for (const config of refused) {
      await expect(resolveHosts(hosts, config)).rejects.toThrow("isn't a host and port")
    }
  })

  test('an address whose host setting is left out gives no host, so nothing may be dialed there', async () => {
    const hosts = [
      '{{ config.host }}:{{ config.port }}',
      '{{ config.sshHost }}:{{ config.sshPort ? config.sshPort : 22 }}',
    ]
    expect(hostNames(await resolveHosts(hosts, { host: 'db.acme.io', port: 5432 }))).toEqual([
      'db.acme.io:5432',
    ])
    const tunnelled = { host: 'db.internal', port: 5432, sshHost: 'bastion.acme.io' }
    expect(hostNames(await resolveHosts(hosts, tunnelled))).toEqual([
      'db.internal:5432',
      'bastion.acme.io:22',
    ])
    expect(hostNames(await resolveHosts(hosts, { ...tunnelled, sshPort: 2222 }))).toContain(
      'bastion.acme.io:2222',
    )
    await expect(resolveHosts(hosts, { host: 'db.acme.io' })).rejects.toThrow('Missing config.port')
  })

  test('a template under a public suffix is a typed host: anyone can register a name under one', async () => {
    expect(await resolveHosts(['{{ config.name }}.com'], { name: 'acme' })).toEqual([
      { host: 'acme.com', kind: 'typed' },
    ])
    expect(await resolveHosts(['{{ config.name }}.co.uk'], { name: 'acme' })).toEqual([
      { host: 'acme.co.uk', kind: 'typed' },
    ])
    expect(await resolveHosts(['{{ config.app }}.herokuapp.com'], { app: 'acme' })).toEqual([
      { host: 'acme.herokuapp.com', kind: 'typed' },
    ])
    expect(await resolveHosts(['{{ config.name }}.acme.co.uk'], { name: 'eu' })).toEqual([
      { host: 'eu.acme.co.uk', kind: 'subdomain' },
    ])
  })

  test('a fixed host takes its subdomains; a missing setting names the entry', async () => {
    const allowed = await resolveHosts(['api.example.com'], {})
    expect(allowed).toEqual([{ host: 'api.example.com', kind: 'fixed' }])
    expect(hostAllowed(allowed, 'eu.api.example.com')).toBe(true)
    expect(hostAllowed(allowed, 'example.com')).toBe(false)
    await expect(resolveHosts(['{{ config.url }}'], {})).rejects.toThrow(
      'hosts[0] ({{ config.url }}): Missing config.url',
    )
  })
})

const stream = {
  name: 'items',
  path: '/items',
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' } } },
}
const settings = [
  { key: 'url', label: 'Address', type: 'string', required: true },
  { key: 'subdomain', label: 'Subdomain', type: 'string', required: true },
  { key: 'sandbox', label: 'Sandbox', type: 'string' },
  { key: 'token', label: 'Token', type: 'secret', required: true },
]

function problemsOf(hosts: string[], baseUrl: string) {
  const input = { id: 'tool', name: 'Tool', hosts, baseUrl, config: settings, streams: [stream] }
  const parsed = parseConnectorSpec(input)
  if (!('problems' in parsed)) return []
  return parsed.problems.map((problem) => `${problem.path.join('.')}: ${problem.message}`)
}

describe('a connector whose host comes from a setting', () => {
  test('reads from the address the setting holds, and only there', async () => {
    const paths: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        paths.push(new URL(request.url).pathname)
        return Response.json([{ id: 1 }])
      },
    })
    try {
      const input = {
        id: 'tool',
        name: 'Tool',
        hosts: ['{{ config.url }}'],
        baseUrl: '{{ config.url }}/api',
        config: [{ key: 'url', label: 'Address', type: 'string', required: true }],
        streams: [stream],
      }
      const parsed = parseConnectorSpec(input)
      if ('problems' in parsed) throw new Error(JSON.stringify(parsed.problems))
      const connector = connectorFromSpec(parsed.spec)
      const config = { url: `http://127.0.0.1:${server.port}` }
      const allowed = await resolveHosts(connector.hosts, config)
      expect(allowed).toEqual([{ host: '127.0.0.1', kind: 'typed' }])
      const ctx = {
        config,
        secrets: {},
        fetch: fetchGuardedByHosts(allowed),
        dial: noDial,
        log: () => {},
        debug: () => {},
        signal: new AbortController().signal,
      }
      const [schema] = await connector.discover(ctx, { landed: [] })
      const messages = await Array.fromAsync(connector.read(ctx, { stream: schema!, state: undefined }))
      expect(paths).toEqual(['/api/items'])
      expect(messages[0]).toMatchObject({ type: 'records', records: [{ id: 1 }] })
    } finally {
      await server.stop(true)
    }
  })
})

describe('a connector whose host comes from a setting, killed mid-sync', () => {
  test('resumes from what it saved, at the same address', async () => {
    const items = [1, 2, 3].map((id) => ({ id, updated: `2026-01-0${id}T00:00:00.000Z` }))
    const requests: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        requests.push(`${url.pathname}${url.search}`)
        const since = url.searchParams.get('since') ?? ''
        const page = Number(url.searchParams.get('page') ?? 1)
        const changed = items.filter((item) => item.updated >= since)
        return Response.json(changed.slice(page - 1, page))
      },
    })
    try {
      const parsed = parseConnectorSpec({
        id: 'tool',
        name: 'Tool',
        hosts: ['{{ config.url }}'],
        baseUrl: '{{ config.url }}/api',
        config: [{ key: 'url', label: 'Address', type: 'string', required: true }],
        streams: [
          {
            ...stream,
            schema: {
              type: 'object',
              properties: { id: { type: 'integer' }, updated: { type: 'string', format: 'date-time' } },
            },
            pagination: { type: 'page', param: 'page' },
            incremental: { cursorField: 'updated', param: 'since', order: 'asc' },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(JSON.stringify(parsed.problems))
      const connector = connectorFromSpec(parsed.spec)
      const config = { url: `http://127.0.0.1:${server.port}` }
      const allowed = await resolveHosts(connector.hosts, config)
      const ctx = {
        config,
        secrets: {},
        fetch: fetchGuardedByHosts(allowed),
        dial: noDial,
        log: () => {},
        debug: () => {},
        signal: new AbortController().signal,
      }
      const [schema] = await connector.discover(ctx, { landed: [] })

      async function read(state: unknown, killAfter?: number) {
        const ids: unknown[] = []
        let saved = state
        let checkpoints = 0
        for await (const message of connector.read(ctx, { stream: schema!, state })) {
          if (message.type === 'records') ids.push(...message.records.map((record) => record.id))
          if (message.type !== 'checkpoint') continue
          saved = message.state
          checkpoints++
          if (checkpoints === killAfter) break
        }
        return { ids, saved }
      }

      const killed = await read(undefined, 1)
      expect(killed.ids).toEqual([1, 2])
      requests.length = 0
      const resumed = await read(killed.saved)
      expect(resumed.ids).toEqual([1, 2, 3])
      expect(requests).toEqual([
        '/api/items?since=2026-01-01T00%3A00%3A00.000Z&page=1',
        '/api/items?since=2026-01-01T00%3A00%3A00.000Z&page=2',
        '/api/items?since=2026-01-01T00%3A00%3A00.000Z&page=3',
        '/api/items?since=2026-01-01T00%3A00%3A00.000Z&page=4',
      ])
    } finally {
      await server.stop(true)
    }
  })
})

describe('a spec whose host comes from a setting', () => {
  test('takes a typed host, a subdomain template and a switch between fixed hosts', () => {
    expect(problemsOf(['{{ config.url }}'], '{{ config.url }}/api/v1')).toEqual([])
    expect(problemsOf(['{{ config.url }}'], 'https://{{ config.url }}/api')).toEqual([])
    const subdomain = 'https://{{ config.subdomain }}.example.com'
    expect(problemsOf(['{{ config.subdomain }}.example.com'], subdomain)).toEqual([])
    expect(problemsOf(['example.com'], `${subdomain}/v2`)).toEqual([])
    const sandbox =
      "{{ config.sandbox = 'yes' ? 'https://sandbox.example.com' : 'https://api.example.com' }}/v1"
    expect(problemsOf(['sandbox.example.com', 'api.example.com'], sandbox)).toEqual([])
  })

  test("refuses a host read from a secret, and a baseUrl host the hosts don't cover", () => {
    expect(problemsOf(['{{ secrets.token }}'], 'https://{{ secrets.token }}')).toEqual([
      'hosts.0: "{{ secrets.token }}" reads secrets, which a host can\'t: read it from a config setting, e.g. ' +
        '{{ config.url }}',
      expect.stringMatching(/^baseUrl: .* reads secrets, which a URL can't/),
    ])
    const whole = "{{ $lookup($, 'secrets').token }}"
    expect(problemsOf([whole], `https://${whole}`)).toEqual([
      expect.stringMatching(
        /^hosts\.0: .* reads the whole input with \$ or \$\$, secrets with it, which a host can't/,
      ),
      expect.stringMatching(
        /^baseUrl: .* reads the whole input with \$ or \$\$, secrets with it, which a URL can't/,
      ),
    ])
    expect(problemsOf(['{{ config.subdomain }}.example.com'], 'https://api.example.com')).toEqual([
      'hosts: hosts must include the baseUrl host "api.example.com"',
    ])
    expect(problemsOf(['{{ config.missing }}'], '{{ config.url }}')).toEqual([
      'hosts.0: "{{ config.missing }}" uses config.missing, which isn\'t in config',
    ])
  })

  test('refuses a fixed host written with a port, saying to write the host alone, which every port is open to', async () => {
    expect(problemsOf(['api.example.com', 'login.example.org:8443'], 'https://api.example.com')).toEqual([
      'hosts.1: "login.example.org:8443" names a port, which a host in hosts can\'t: a host is allowed on every ' +
        'port, so write it without one, as "login.example.org"',
    ])
    expect(problemsOf(['api.example.com', '[::1]:8080'], 'https://api.example.com')).toEqual([
      expect.stringContaining('hosts.1: "[::1]:8080" names a port'),
    ])
    expect(problemsOf(['api.example.com', 'login.example.org'], 'https://api.example.com')).toEqual([])
    const allowed = await resolveHosts(['login.example.org'], {})
    expect(hostAllowed(allowed, new URL('https://login.example.org:8443/token').hostname)).toBe(true)
    await expect(resolveHosts(['login.example.org:8443'], {})).rejects.toThrow(
      'hosts[0]: "login.example.org:8443" names a port, which a host in hosts can\'t: a host is allowed on every ' +
        'port, so write it without one, as "login.example.org"',
    )
  })

  test('refuses fixed hosts written as URLs or with paths, saying what bare host to write', async () => {
    expect(problemsOf(['api.example.com', 'https://login.example.org'], 'https://api.example.com')).toEqual([
      'hosts.1: "https://login.example.org" is a URL, not a host: write the host name alone, as "login.example.org"',
    ])
    expect(
      problemsOf(['api.example.com', 'https://login.example.org:8443'], 'https://api.example.com'),
    ).toEqual([
      'hosts.1: "https://login.example.org:8443" is a URL, not a host: write the host name alone, as "login.example.org"',
    ])
    expect(problemsOf(['api.example.com', 'login.example.org/'], 'https://api.example.com')).toEqual([
      'hosts.1: "login.example.org/" isn\'t a bare host: write the host name alone, as "login.example.org"',
    ])
    expect(problemsOf(['api.example.com', 'login.example.org:8443/'], 'https://api.example.com')).toEqual([
      'hosts.1: "login.example.org:8443/" isn\'t a bare host: write the host name alone, as "login.example.org"',
    ])
    await expect(resolveHosts(['https://login.example.org'], {})).rejects.toThrow(
      'hosts[0]: "https://login.example.org" is a URL, not a host: write the host name alone, as "login.example.org"',
    )
    await expect(resolveHosts(['login.example.org/'], {})).rejects.toThrow(
      'hosts[0]: "login.example.org/" isn\'t a bare host: write the host name alone, as "login.example.org"',
    )
  })

  test('refuses a regex in a host template, which the engine resolves outside the connector process', async () => {
    const templates = [
      "{{ $replace(config.url, /^https?:\\/\\//, '') }}",
      '{{ $match(config.url, /[a-z]+/).match }}.example.com',
      "{{ $eval('config.url') }}",
      "{{ $string($parseTime(config.url, '%Y')) }}.example.com",
    ]
    for (const template of templates) {
      expect([template, problemsOf([template], '{{ config.url }}')]).toEqual([
        template,
        [expect.stringContaining("hosts.0: a host template can't run a regex")],
      ])
      await expect(resolveHosts([template], { url: 'tool.example.com' })).rejects.toThrow(
        "hosts[0]: a host template can't run a regex",
      )
    }
  })
})
