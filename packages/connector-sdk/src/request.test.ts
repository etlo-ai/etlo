import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { createServer, type AddressInfo } from 'node:net'
import { formatDuration } from './duration.ts'
import {
  noDial,
  parseResponseJson,
  BACKOFF_MS,
  HttpError,
  MAX_RETRY_AFTER_MS,
  request,
  REQUEST_TIMEOUT_MS,
  ResponseSkipped,
  type ConnectorContext,
  type ResponseRule,
  type TraceEvent,
} from './connector.ts'

const hung = (init?: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }),
  )

function context(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  controller = new AbortController(),
) {
  const waits: number[] = []
  const logs: string[] = []
  const debugs: string[] = []
  const traced: TraceEvent[] = []
  const ctx: ConnectorContext = {
    config: {},
    secrets: {},
    fetch: fetch as typeof globalThis.fetch,
    dial: noDial,
    log: (message) => logs.push(message),
    debug: (message) => debugs.push(message),
    signal: controller.signal,
    waitingUntil: (until) => waits.push(until),
    trace: (event) => traced.push(event),
    requestLimits: {
      retries: 5,
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxRetryAfterMs: MAX_RETRY_AFTER_MS,
      run: 'a sync',
      backoffMs: 5,
    },
  }
  return { ctx, waits, logs, debugs, traced }
}

test('an integer past 2^53 in a JSON body reads as its digits; every other number stays a number', async () => {
  const body = '{"id":1311706813464461313,"below":-9007199254740993,"safe":42,"ratio":1.5,"big":1e300}'
  const { ctx } = context(async () => new Response(body))
  const response = await request(ctx, 'https://api.example.com/tweet')
  expect(response.json).toEqual({
    id: '1311706813464461313',
    below: '-9007199254740993',
    safe: 42,
    ratio: 1.5,
    big: 1e300,
  })
})

const keepsUnsafeIntegerDigits = (body: string): unknown =>
  JSON.parse(body, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number' || Number.isSafeInteger(value)) return value
    const source = context?.source
    return source !== undefined && /^-?\d+$/.test(source) ? source : value
  })

const seeded = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}

function jsonBodies(count: number) {
  const random = seeded(29)
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
  const digits = (length: number) =>
    String(1 + Math.floor(random() * 9)) +
    Array.from({ length: length - 1 }, () => Math.floor(random() * 10)).join('')
  const number = () =>
    pick([
      () => digits(1 + Math.floor(random() * 22)),
      () => `-${digits(14 + Math.floor(random() * 6))}`,
      () =>
        pick(['9007199254740991', '9007199254740992', '9007199254740993', '-9007199254740993', '0', '-0']),
      () => `${digits(1 + Math.floor(random() * 18))}.${digits(1 + Math.floor(random() * 20))}`,
      () =>
        `${digits(1 + Math.floor(random() * 3))}e${pick(['', '+', '-'])}${digits(1 + Math.floor(random() * 2))}`,
      () => `${digits(17)}e${pick(['', '-'])}${digits(1)}`,
      () => `0.${digits(16 + Math.floor(random() * 4))}E-1`,
    ])()
  const text = () =>
    JSON.stringify(pick(['', 'id_', 'x', '\\"', '"quoted ']) + digits(1 + Math.floor(random() * 25)))
  const value = (depth: number): string => {
    const kind = depth > 3 ? Math.floor(random() * 3) : Math.floor(random() * 5)
    if (kind === 0) return number()
    if (kind === 1) return text()
    if (kind === 2) return pick(['true', 'false', 'null'])
    const length = Math.floor(random() * 4)
    if (kind === 3) {
      return `[${Array.from({ length }, () => value(depth + 1)).join(pick([',', ' , ', ',\n']))}]`
    }
    return `{${Array.from({ length }, (_, i) => `${random() < 0.5 ? text() : JSON.stringify(`k${i}`)}: ${value(depth + 1)}`).join(',')}}`
  }
  return Array.from({ length: count }, () => pick(['', ' ', '\n']) + value(0) + pick(['', ' ', '\n']))
}

test('a body parses to the same value as through the reviver that keeps unsafe integers as digits', () => {
  const bodies = jsonBodies(5000)
  expect(bodies.filter((body) => /\d{16}/.test(body)).length).toBeGreaterThan(1000)
  expect(bodies.filter((body) => !/\d{16}/.test(body)).length).toBeGreaterThan(1000)
  for (const body of bodies) {
    expect([body, parseResponseJson(body)]).toStrictEqual([body, keepsUnsafeIntegerDigits(body)])
  }
})

test('an integer past 2^53 at the start or end of a body still reads as its digits', () => {
  expect(parseResponseJson('12345678901234567890')).toBe('12345678901234567890')
  expect(parseResponseJson('-12345678901234567890 ')).toBe('-12345678901234567890')
  expect(parseResponseJson('[1.12345678901234567, 12345678901234567]')).toStrictEqual([
    1.123_456_789_012_345_7,
    '12345678901234567',
  ])
})

test('a hung request times out and is retried', async () => {
  let calls = 0
  const { ctx } = context((_, init) =>
    ++calls === 1 ? hung(init) : Promise.resolve(Response.json({ ok: true })),
  )
  const response = await request(ctx, 'https://api.example.com/items', {}, { timeoutMs: 50 })
  expect(response.json).toEqual({ ok: true })
  expect(calls).toBe(2)
})

test('a request that keeps timing out fails once its retries run out', async () => {
  let calls = 0
  const { ctx } = context((_, init) => {
    calls++
    return hung(init)
  })
  await expect(
    request(ctx, 'https://api.example.com/items?token=secret', {}, { timeoutMs: 20, retries: 1 }),
  ).rejects.toThrow('Request to https://api.example.com/items timed out after 20 ms')
  expect(calls).toBe(2)
})

// Bun: fetch rejects a connection that fails with a TypeError carrying the code.
const connectionError = (code: string, message: string) => Object.assign(new TypeError(message), { code })

const handshake = 'EPROTO: The TLS handshake failed. Does the server speak TLS on this port?'

test('a connection that fails is sent again, with a log line and a trace entry saying why', async () => {
  let calls = 0
  const { ctx, logs, traced } = context(async () => {
    if (++calls === 1) throw connectionError('EPROTO', handshake)
    return Response.json({ ok: true })
  })
  const response = await request(ctx, 'https://api.example.com/items?token=secret')
  expect(response.json).toEqual({ ok: true })
  const reason = `Request to https://api.example.com/items failed: ${handshake}`
  expect(logs).toEqual([`${reason}; retrying in 5 ms (retry 1 of 5)`])
  expect(traced[0]).toEqual({ type: 'retry', attempt: 1, reason })
})

test('a connection that keeps failing fails the request once its retries run out, naming the URL', async () => {
  let calls = 0
  const { ctx } = context(async () => {
    calls++
    throw connectionError('ECONNRESET', 'ECONNRESET: The socket connection was closed unexpectedly.')
  })
  await expect(request(ctx, 'https://api.example.com/items', {}, { retries: 1 })).rejects.toThrow(
    'Request to https://api.example.com/items failed on all 2 attempts: ' +
      'ECONNRESET: The socket connection was closed unexpectedly.',
  )
  expect(calls).toBe(2)
})

test('a refused host, a bad certificate or a name that does not resolve fails at once', async () => {
  const failures = [
    new Error('Connector "x" tried to reach evil.example.com, which isn\'t in its hosts (api.example.com)'),
    connectionError('CERT_HAS_EXPIRED', 'certificate has expired'),
    connectionError('ENOTFOUND', 'getaddrinfo ENOTFOUND api.example.com'),
  ]
  for (const failure of failures) {
    let calls = 0
    const { ctx } = context(async () => {
      calls++
      throw failure
    })
    await expect(request(ctx, 'https://api.example.com/items')).rejects.toBe(failure)
    expect(calls).toBe(1)
  }
})

test("a real connection the server resets is retried, as Bun's fetch reports it", async () => {
  let connections = 0
  const server = createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', () => {
      if (++connections === 1) return socket.resetAndDestroy()
      socket.end('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n{"ok":true}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    const { ctx, logs } = context((url, init) => fetch(url, init))
    const response = await request(ctx, `http://127.0.0.1:${port}/items`)
    expect(response.json).toEqual({ ok: true })
    expect(logs[0]).toStartWith(`Request to http://127.0.0.1:${port}/items failed: ECONNRESET`)
  } finally {
    server.close()
  }
})

test('a stop during a request wins over the timeout and is not retried', async () => {
  const controller = new AbortController()
  let calls = 0
  const { ctx } = context((_, init) => {
    calls++
    setTimeout(() => controller.abort(new Error('Sync stopped')), 10)
    return hung(init)
  }, controller)
  await expect(request(ctx, 'https://api.example.com/items', {}, { timeoutMs: 1000 })).rejects.toThrow(
    'Sync stopped',
  )
  expect(calls).toBe(1)
})

test('a sync already stopped makes no request', async () => {
  const controller = new AbortController()
  controller.abort(new Error('Sync stopped'))
  const { ctx } = context(async (_, init) => {
    init?.signal?.throwIfAborted()
    return Response.json({ ok: true })
  }, controller)
  await expect(request(ctx, 'https://api.example.com/items')).rejects.toThrow('Sync stopped')
})

test('a stop cuts a retry wait short', async () => {
  const controller = new AbortController()
  const { ctx } = context(async () => {
    setTimeout(() => controller.abort(new Error('Sync stopped')), 10)
    return new Response('busy', { status: 503 })
  }, controller)
  ctx.requestLimits = undefined
  const started = performance.now()
  await expect(request(ctx, 'https://api.example.com/items')).rejects.toThrow('Sync stopped')
  expect(performance.now() - started).toBeLessThan(BACKOFF_MS - 100)
})

test('a Retry-After wait is reported to the runtime before sleeping', async () => {
  let calls = 0
  const { ctx, waits } = context(async () =>
    ++calls === 1
      ? new Response('slow down', { status: 429, headers: { 'retry-after': '0.05' } })
      : Response.json([1]),
  )
  const before = Date.now()
  expect((await request(ctx, 'https://api.example.com/items')).json).toEqual([1])
  expect(waits).toHaveLength(1)
  expect(waits[0]!).toBeGreaterThanOrEqual(before + 50)
})

test('each retry is traced with its reason, and each sleep before the next attempt with its length', async () => {
  let calls = 0
  const { ctx, traced } = context(async (_, init) => {
    calls++
    if (calls === 1) return hung(init)
    if (calls === 2) return new Response('down', { status: 503 })
    if (calls === 3) return new Response('slow down', { status: 429, headers: { 'retry-after': '0.05' } })
    return Response.json([1])
  })
  await request(ctx, 'https://api.example.com/items?key=secret', {}, { timeoutMs: 20 })
  expect(traced).toEqual([
    { type: 'retry', attempt: 1, reason: 'Request to https://api.example.com/items timed out after 20 ms' },
    { type: 'wait', reason: 'backoff', ms: 5 },
    { type: 'retry', attempt: 2, reason: 'HTTP 503 from https://api.example.com/items' },
    { type: 'wait', reason: 'backoff', ms: 10 },
    { type: 'retry', attempt: 3, reason: 'HTTP 429 from https://api.example.com/items' },
    { type: 'wait', reason: 'Retry-After', ms: 50 },
  ])
})

test('a Retry-After over 15 minutes fails the request instead of waiting', async () => {
  const { ctx, waits } = context(
    async () => new Response('come back tomorrow', { status: 429, headers: { 'retry-after': '86400' } }),
  )
  await expect(request(ctx, 'https://api.example.com/items')).rejects.toThrow(
    'HTTP 429 from https://api.example.com/items: the server asked to wait 1 day before retrying, longer than the 15 min a sync waits',
  )
  expect(waits).toEqual([])
})

test('each response is one debug line: method, URL without its query string, status and time', async () => {
  let calls = 0
  const { ctx, logs, debugs } = context(async () =>
    ++calls === 1 ? new Response('busy', { status: 503 }) : Response.json({ ok: true }),
  )
  await request(ctx, 'https://api.example.com/items?token=secret&page=2', { method: 'post' }, { retries: 1 })
  expect(debugs).toHaveLength(2)
  expect(debugs[0]!).toMatch(/^POST https:\/\/api\.example\.com\/items 503 in \d+ ms$/)
  expect(debugs[1]!).toMatch(/^POST https:\/\/api\.example\.com\/items 200 in \d+ ms$/)
  expect(logs).toEqual(['HTTP 503 from https://api.example.com/items; retrying in 5 ms (retry 1 of 1)'])
  for (const line of [...logs, ...debugs]) expect(line).not.toContain('secret')
})

test('Cloudflare 52x statuses are named in plain words, and an HTML error page shrinks to its title', async () => {
  const page =
    '<!DOCTYPE html><html><head><title>example.com | 521: Web server is down</title></head><body>…</body></html>'
  const { ctx, logs } = context(async () => new Response(page, { status: 521 }))
  const error = await request(ctx, 'https://api.example.com/items', {}, { retries: 1 }).catch(
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(HttpError)
  expect((error as HttpError).unavailable).toBe(true)
  expect((error as HttpError).message).toBe(
    'HTTP 521 from https://api.example.com/items (Cloudflare: the origin server is down) after 2 attempts. ' +
      'The API looks down; try again later. Response: example.com | 521: Web server is down',
  )
  expect(logs).toEqual([
    'HTTP 521 from https://api.example.com/items (Cloudflare: the origin server is down); retrying in 5 ms (retry 1 of 1)',
  ])
})

test('a JSON problem body, as Cloudflare sends to JSON clients, shrinks to its title; other JSON stays as is', async () => {
  const problem = {
    type: 'https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-522/',
    title: 'Error 522: Connection timed out',
    status: 522,
    detail: 'Cloudflare could not establish a TCP connection to the origin server.',
  }
  const { ctx } = context(async () => Response.json(problem, { status: 522 }))
  await expect(request(ctx, 'https://api.example.com/items', {}, { retries: 0 })).rejects.toThrow(
    'HTTP 522 from https://api.example.com/items (Cloudflare: the origin server timed out). ' +
      'The API looks down; try again later. Response: Error 522: Connection timed out',
  )

  const other = context(async () => Response.json({ error: 'bad_request', title: 'Bad' }, { status: 400 }))
  await expect(request(other.ctx, 'https://api.example.com/items')).rejects.toThrow(
    'HTTP 400 from https://api.example.com/items: {"error":"bad_request","title":"Bad"}',
  )
})

test('request limits on the context cap the retries a call asks for and the Retry-After it waits', async () => {
  let calls = 0
  const { ctx, waits } = context(async () => {
    calls++
    return new Response('busy', { status: 503, headers: { 'retry-after': '30' } })
  })
  ctx.requestLimits = { retries: 0, timeoutMs: 1000, maxRetryAfterMs: 10_000, run: 'a connector test' }
  await expect(request(ctx, 'https://api.example.com/items', {}, { retries: 5 })).rejects.toThrow(
    'HTTP 503 from https://api.example.com/items. The API looks down; try again later. Response: busy',
  )
  expect(calls).toBe(1)
  expect(waits).toEqual([])

  ctx.requestLimits = { ...ctx.requestLimits, retries: 1 }
  await expect(request(ctx, 'https://api.example.com/items')).rejects.toThrow(
    'HTTP 503 from https://api.example.com/items: the server asked to wait 30 s before retrying, ' +
      'longer than the 10 s a connector test waits. The API looks down; try again later.',
  )
  expect(calls).toBe(2)
  expect(waits).toEqual([])
})

const githubRules: ResponseRule[] = [
  {
    status: [403],
    header: { name: 'X-RateLimit-Remaining', equals: '0' },
    action: 'retry',
    resetHeader: 'X-RateLimit-Reset',
  },
  { body: 'secondary rate limit', action: 'retry' },
  { status: [409], action: 'skip', message: 'the repository is empty' },
  {
    status: [401],
    action: 'fail',
    message: 'the token is invalid or expired; update it in the source settings.',
  },
]

const T0 = new Date('2026-01-01T00:00:00.900Z')
afterEach(() => setSystemTime())

test('a retry rule waits until the reset header says the rate limit refills', async () => {
  setSystemTime(T0)
  let calls = 0
  const { ctx, waits, logs } = context(async () =>
    ++calls === 1
      ? new Response('{"message":"API rate limit exceeded"}', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1767225600' },
        })
      : Response.json([1]),
  )
  expect((await request(ctx, 'https://api.example.com/items', {}, { rules: githubRules })).json).toEqual([1])
  expect(waits).toHaveLength(1)
  expect(logs[0]).toContain('(X-RateLimit-Reset)')
})

test('without a matching rule a 403 still fails, as before', async () => {
  const { ctx } = context(async () => new Response('{"message":"Must have admin rights"}', { status: 403 }))
  await expect(request(ctx, 'https://api.example.com/items', {}, { rules: githubRules })).rejects.toThrow(
    'HTTP 403 from https://api.example.com/items: {"message":"Must have admin rights"}',
  )
})

test('a body rule ignores case, and matches only error statuses unless a 2xx is listed', async () => {
  let calls = 0
  const { ctx } = context(async () =>
    ++calls === 1
      ? new Response('You have exceeded a Secondary Rate Limit', { status: 403 })
      : Response.json([1]),
  )
  expect((await request(ctx, 'https://api.example.com/items', {}, { rules: githubRules })).json).toEqual([1])
  expect(calls).toBe(2)

  const ok = context(async () => Response.json(['secondary rate limit']))
  const response = await request(ok.ctx, 'https://api.example.com/items', {}, { rules: githubRules })
  expect(response.json).toEqual(['secondary rate limit'])
})

test('a rule listing 200 catches an error the API reports with status 200', async () => {
  let calls = 0
  const rules: ResponseRule[] = [{ status: [200], body: '"type":\\s*"RATE_LIMITED"', action: 'retry' }]
  const { ctx } = context(async () =>
    ++calls === 1 ? Response.json({ errors: [{ type: 'RATE_LIMITED' }] }) : Response.json({ data: 1 }),
  )
  expect((await request(ctx, 'https://api.example.com/graphql', {}, { rules })).json).toEqual({ data: 1 })
  expect(calls).toBe(2)
})

test('a skip rule throws ResponseSkipped with its message, without retrying', async () => {
  let calls = 0
  const { ctx } = context(async () => {
    calls++
    return new Response('{"message":"Git Repository is empty."}', { status: 409 })
  })
  const sent = request(ctx, 'https://api.example.com/repos/a/b/commits', {}, { rules: githubRules })
  const error = await sent.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(ResponseSkipped)
  expect((error as ResponseSkipped).message).toBe(
    'HTTP 409 from https://api.example.com/repos/a/b/commits: the repository is empty',
  )
  expect(calls).toBe(1)
})

test('a fail rule fails at once with its message and what the API said, without the query string', async () => {
  let calls = 0
  const { ctx } = context(async () => {
    calls++
    return new Response('{"message":"Bad credentials"}', { status: 401 })
  })
  const sent = request(ctx, 'https://api.example.com/user?access_token=secret', {}, { rules: githubRules })
  const error = await sent.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(HttpError)
  expect((error as HttpError).message).toBe(
    'HTTP 401 from https://api.example.com/user: the token is invalid or expired; update it in the source settings. ' +
      'The API said: {"message":"Bad credentials"}',
  )
  expect(calls).toBe(1)
})

test('a reset over 15 minutes away fails instead of waiting', async () => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600)
  const headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }
  const { ctx, waits } = context(async () => new Response('{}', { status: 403, headers }))
  await expect(request(ctx, 'https://api.example.com/items', {}, { rules: githubRules })).rejects.toThrow(
    'before retrying, longer than the 15 min a sync waits',
  )
  expect(waits).toEqual([])
})

test('a Retry-After date is honoured too', async () => {
  setSystemTime(T0)
  let calls = 0
  const { ctx, waits } = context(async () =>
    ++calls === 1
      ? new Response('busy', { status: 503, headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:01 GMT' } })
      : Response.json([1]),
  )
  expect((await request(ctx, 'https://api.example.com/items')).json).toEqual([1])
  expect(waits).toHaveLength(1)
})

test('a header rule without equals matches whenever the header is present', async () => {
  const rules: ResponseRule[] = [
    {
      status: [403],
      header: { name: 'X-GitHub-SSO' },
      action: 'fail',
      message: 'the organization requires single sign-on; authorize the token for it.',
    },
  ]
  const sso = context(
    async () =>
      new Response('{"message":"Resource protected by organization SAML enforcement."}', {
        status: 403,
        headers: { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso' },
      }),
  )
  await expect(request(sso.ctx, 'https://api.example.com/items', {}, { rules })).rejects.toThrow(
    'the organization requires single sign-on',
  )
  const plain = context(async () => new Response('{"message":"Forbidden"}', { status: 403 }))
  await expect(request(plain.ctx, 'https://api.example.com/items', {}, { rules })).rejects.toThrow(
    'HTTP 403 from https://api.example.com/items: {"message":"Forbidden"}',
  )
})

test("a reset header already past falls back to the usual backoff, which the runtime isn't told of, since the API declared no wait", async () => {
  let calls = 0
  const reset = String(Math.floor(Date.now() / 1000) - 60)
  const { ctx, waits, logs } = context(async () =>
    ++calls === 1
      ? new Response('{}', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset },
        })
      : Response.json([1]),
  )
  expect((await request(ctx, 'https://api.example.com/items', {}, { rules: githubRules })).json).toEqual([1])
  expect(waits).toEqual([])
  expect(logs[0]).not.toContain('X-RateLimit-Reset')
  expect(logs[0]).toContain('retrying in')
})

test('a retry rule that runs out of retries fails with its message and the attempts', async () => {
  let calls = 0
  const rules: ResponseRule[] = [
    { status: [403], action: 'retry', message: 'the rate limit is used up; try again later.' },
  ]
  const { ctx } = context(async () => {
    calls++
    return new Response('{"message":"API rate limit exceeded"}', { status: 403 })
  })
  const sent = request(ctx, 'https://api.example.com/items', {}, { rules, retries: 1 })
  await expect(sent).rejects.toThrow(
    'HTTP 403 from https://api.example.com/items after 2 attempts: the rate limit is used up; try again later. ' +
      'The API said: {"message":"API rate limit exceeded"}',
  )
  expect(calls).toBe(2)
})

test('durations read in minutes up to two hours, then in hours and days', () => {
  expect(formatDuration(45_000)).toBe('45 s')
  expect(formatDuration(90 * 60_000)).toBe('90 min')
  expect(formatDuration(119 * 60_000)).toBe('119 min')
  expect(formatDuration(2 * 3_600_000)).toBe('2 h')
  expect(formatDuration(86_400_000)).toBe('1 day')
})
