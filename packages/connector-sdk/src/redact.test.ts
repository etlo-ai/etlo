import { expect, test } from 'bun:test'
import { errorMessage, MIN_REDACTED_SECRET_LENGTH, redact } from './connector.ts'
import { maskBody, maskDeep, maskJwts, maskValues } from './masking.ts'
import { maskedBySession } from './network.ts'

test('a secret that contains another is masked whole, in whichever order the secrets come', () => {
  expect(redact('key ABCD1234', { a: 'ABCD', b: 'ABCD1234' })).toBe('key ***')
  expect(redact('key ABCD1234', { b: 'ABCD1234', a: 'ABCD' })).toBe('key ***')
})

test("an encoded form of a secret is masked whole when it contains another secret's form", () => {
  expect(redact('GET /?q=ABCD%201234 failed', { a: 'ABCD', b: 'ABCD 1234' })).toBe('GET /?q=*** failed')
  expect(redact('body {"q":"ABCD \\"1234\\""}', { a: 'ABCD', b: 'ABCD "1234"' })).toBe('body {"q":"***"}')
})

test('two secrets that overlap in the text are both masked, with no part of either left', () => {
  expect(redact('token ABCDEFGHIJ', { a: 'ABCDEF', b: 'DEFGHIJ' })).toBe('token ***')
  expect(redact('token ABCDEFGHIJ', { b: 'DEFGHIJ', a: 'ABCDEF' })).toBe('token ***')
})

test('a secret repeated back to back is masked each time', () => {
  expect(redact('ABCDABCD', { a: 'ABCD' })).toBe('******')
})

test("a secret under four characters is left as it is, so a dummy basic-auth password such as x doesn't garble every message", () => {
  const short = 'x'.repeat(MIN_REDACTED_SECRET_LENGTH - 1)
  const long = 'y'.repeat(MIN_REDACTED_SECRET_LENGTH)
  expect(MIN_REDACTED_SECRET_LENGTH).toBe(4)
  expect(redact(`user ${short} ${long}`, { short, long })).toBe(`user ${short} ***`)
  expect(redact(long, { long })).toBe('***')
  expect(redact(short, { long })).toBe(short)
  expect(errorMessage(new Error('boom'))).toBe('boom')
  expect(errorMessage('plain text')).toBe('plain text')
})

test('a run of text that repeats a secret over itself is masked once', () => {
  expect(redact('key aaaaaaa end', { a: 'aaaa' })).toBe('key *** end')
})

test('a secret a connector saved as nothing is skipped, and the others are still masked', () => {
  expect(redact('key ABCD1234', { absent: undefined, key: 'ABCD1234' })).toBe('key ***')
})

test('a secret with a lone surrogate is masked where an API echoes the body it was sent in, U+FFFD in its place', () => {
  const lone = 'abcd\uD800|efgh'
  const echoed = new TextDecoder().decode(new TextEncoder().encode(lone))
  expect(redact(`echoed: ${echoed}`, { lone })).toBe('echoed: ***')
})

test("a secret with line breaks, as a PEM key has, is masked where a JSON body or an expression's error quotes it escaped", () => {
  const pem = 'line one\nline two'
  expect(redact(`body ${JSON.stringify({ key: pem })}`, { pem })).toBe('body {"key":"***"}')
  expect(redact(`Unable to cast value to a number: ${JSON.stringify(pem)}`, { pem })).toBe(
    'Unable to cast value to a number: "***"',
  )
})

test('a secret with a lone surrogate is masked as it is and JSON-escaped, and the other secrets in every form', () => {
  const lone = 'abcd\uD800efgh'
  const text = `failed: ${lone} ${JSON.stringify({ lone })} ?k=sk%20live`
  expect(redact(text, { lone, other: 'sk live' })).toBe('failed: *** {"lone":"***"} ?k=***')
})

test('a secret with a lone surrogate is masked in a URL, which sends U+FFFD in its place', () => {
  const lone = 'abcd\uD800|efgh'
  const url = new URL(`https://api.test/x/${lone}/y`)
  url.searchParams.set('k', lone)
  expect(redact(`GET ${url.href} failed`, { lone })).toBe('GET https://api.test/x/***/y?k=*** failed')
})

test('a secret whose surrogates pair up, as an emoji has, is still masked URL-encoded', () => {
  expect(redact(`?k=${encodeURIComponent('sk😀live')}`, { key: 'sk😀live' })).toBe('?k=***')
})

test('an etlo_mcp_ access token is masked unconditionally even when not passed in secrets, while its display hint stays readable', () => {
  const raw = 'etlo_mcp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-abc'
  expect(redact(`Authorization: Bearer ${raw}`, {})).toBe('Authorization: Bearer ***')
  expect(redact(`error echoing ${raw} and ${raw}`, {})).toBe('error echoing *** and ***')
  expect(redact(`{"token":"${raw}"}`, {})).toBe('{"token":"***"}')
  expect(redact(`Authorization: Bearer ${raw}`, { token: raw })).toBe('Authorization: Bearer ***')
  expect(redact('hint: etlo_mcp_…_abc', {})).toBe('hint: etlo_mcp_…_abc')
})

test('a secret containing an apostrophe is masked in both SQL-doubled and DuckDB E-string backslash-escaped literals', () => {
  const secret = "abc'def"
  expect(redact("where x != 'abc''def'", { secret })).toBe("where x != '***'")
  expect(redact("where x != E'abc\\'def'", { secret })).toBe("where x != E'***'")
  const slashQuote = "abc\\'def"
  expect(redact("where x != E'abc\\\\\\'def'", { slashQuote })).toBe("where x != E'***'")
})

test('secrets and etlo_mcp_ tokens are masked in LIKE-escaped and JSON-encoded LIKE-escaped forms', () => {
  const stripeKey = 'sk_live_999888777'
  expect(redact(`region ILIKE '%sk\\_live\\_999888777%' ESCAPE '\\'`, { key: stripeKey })).toBe(
    `region ILIKE '%***%' ESCAPE '\\'`,
  )
  expect(redact(JSON.stringify({ sql: `ILIKE '%sk\\_live\\_999888777%'` }), { key: stripeKey })).toBe(
    '{"sql":"ILIKE \'%***%\'"}',
  )

  const complex = "sec%ret_val\\1'2"
  const likeForm = "sec\\%ret\\_val\\\\1''2"
  expect(redact(`x ILIKE '%${likeForm}%' ESCAPE '\\'`, { complex })).toBe(`x ILIKE '%***%' ESCAPE '\\'`)
  expect(redact(JSON.stringify({ sql: likeForm }), { complex })).toBe('{"sql":"***"}')

  const mcpToken = 'etlo_mcp_AbCdEfGh123456'
  expect(redact(`region ILIKE '%etlo\\_mcp\\_AbCdEfGh123456%' ESCAPE '\\'`, {})).toBe(
    `region ILIKE '%***%' ESCAPE '\\'`,
  )
  expect(redact(JSON.stringify({ sql: `etlo\\_mcp\\_AbCdEfGh123456` }), {})).toBe('{"sql":"***"}')
  expect(redact(`etlo\\_mcp\\_part\\_one\\_1234`, {})).toBe('***')
  expect(redact(`hint: etlo\\_mcp\\_…\\_abc and ${mcpToken.slice(0, 12)}`, {})).toBe(
    'hint: etlo\\_mcp\\_…\\_abc and etlo_mcp_AbC',
  )
})

test('a value a session keeps is masked at any depth, as written, URL-encoded or JSON-escaped', () => {
  const token = 'tok/en+value"1'
  const result = maskedBySession(
    { url: `https://example.com/?s=${encodeURIComponent(token)}`, body: JSON.stringify({ token }) },
    [token],
  )
  expect(result).toEqual({ url: 'https://example.com/?s=***', body: '{"token":"***"}' })
})

test("masking walks values, so it can't break an escape the way masking JSON text would", () => {
  const kept = 'n1234567'
  const value = { text: 'line\n1234567 and n1234567' }
  expect(maskedBySession(value, [kept])).toEqual({ text: 'line\n1234567 and ***' })
})

test('a value shorter than a token, a theme or a language, is left as it is', () => {
  expect(maskValues('theme=dark', ['dark'])).toBe('theme=dark')
  const payload = { items: [{ title: 'Hello' }] }
  expect(maskedBySession(payload, ['short', ''])).toBe(payload)
})

test('values under a key naming a credential are masked only when asked, never the key', () => {
  const value = { access_token: 'abc', nested: { ApiKey: 42, theme: 'dark' }, session_date: '2026-11-06' }
  expect(maskDeep(value, (text) => text)).toEqual(value)
  const masked: unknown = maskDeep(value, (text) => text, { credentialKeys: true })
  expect(masked).toEqual({
    access_token: '***',
    nested: { ApiKey: '***', theme: 'dark' },
    session_date: '***',
  })
})

test('a JSON body is masked by its keys and values; any other body as text', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZGEifQ.c2lnbmF0dXJl'
  expect(JSON.parse(maskBody(JSON.stringify({ password: 'x', note: jwt }), maskJwts))).toEqual({
    password: '***',
    note: '***',
  })
  expect(maskBody(`<p>${jwt}</p>`, maskJwts)).toBe('<p>***</p>')
})

test('the password in a URI’s user-info is masked, known or not, however short', () => {
  expect(redact('no route to postgres://etlo:pw@db.example.com:5432/shop', {})).toBe(
    'no route to postgres://etlo:***@db.example.com:5432/shop',
  )
  expect(redact('postgresql://u:p@ss@h/d and https://example.com/a:b@c', {})).toBe(
    'postgresql://u:***@h/d and https://example.com/a:b@c',
  )
})

test('the value of a password= pair is masked, quoted or not, in a key=value string or a query', () => {
  expect(redact("host=db password='it\\'s secret' user=etlo", {})).toBe('host=db password=*** user=etlo')
  expect(redact('host=db password = abc sslpassword=xyz user=etlo', {})).toBe(
    'host=db password = *** sslpassword=*** user=etlo',
  )
  expect(redact('https://h/?user=x&password=p%40w&sslmode=require', {})).toBe(
    'https://h/?user=x&password=***&sslmode=require',
  )
})

test('maskDeep and maskBody preserve own __proto__ keys without mutating prototypes', () => {
  const parsed = JSON.parse('{"__proto__":{"isAdmin":true},"token":"supersecret123"}') as Record<
    string,
    unknown
  >
  const masked = maskDeep(parsed, (t) => t.replace('supersecret123', '***'), { credentialKeys: true })
  expect(Object.hasOwn(masked, '__proto__')).toBe(true)
  expect(masked.isAdmin).toBeUndefined()
  expect(masked.token).toBe('***')

  const body = maskBody('{"__proto__":{"isAdmin":true},"token":"supersecret123"}', (t) => t)
  expect(body).toContain('"__proto__":')
  expect(body).toContain('"token":"***"')
})

test('errorMessage unwraps Error instances and stringifies non-Error throws', () => {
  expect(errorMessage(new Error('boom'))).toBe('boom')
  expect(errorMessage('plain')).toBe('plain')
})
