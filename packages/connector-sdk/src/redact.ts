export function errorMessage(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
}

export const MIN_REDACTED_SECRET_LENGTH = 4

export const ACCESS_TOKEN_PREFIX = 'etlo_mcp_'

export function createRedactor(secrets: Record<string, string | undefined>): (text: string) => string {
  const formSet = new Set<string>()
  for (const value of Object.values(secrets)) {
    if (typeof value !== 'string' || value.length < MIN_REDACTED_SECRET_LENGTH) continue
    for (const form of secretForms(value)) formSet.add(form)
  }
  const forms = [...formSet]
  return (text: string) => applyRedactor(text, forms)
}

export function redact(text: string, secrets: Record<string, string | undefined>) {
  if (text.length < MIN_REDACTED_SECRET_LENGTH) return text
  return createRedactor(secrets)(text)
}

function applyRedactor(text: string, forms: readonly string[]): string {
  if (text.length < MIN_REDACTED_SECRET_LENGTH) return text
  let spans: TextSpan[] | undefined
  for (const form of forms) {
    let start = text.indexOf(form)
    if (start === -1) continue
    spans ??= []
    while (start !== -1) {
      spans.push({ start, end: start + form.length })
      start = text.indexOf(form, start + 1)
    }
  }
  spans = appendPasswordSpans(text, spans)
  if (spans === undefined || spans.length === 0) return text
  let result = ''
  let shownFrom = 0
  for (const span of maskedSpans(spans)) {
    result += `${text.slice(shownFrom, span.start)}***`
    shownFrom = span.end
  }
  return result + text.slice(shownFrom)
}

interface TextSpan {
  start: number
  end: number
}

function maskedSpans(spans: TextSpan[]) {
  if (spans.length <= 1) return spans
  const joined: TextSpan[] = []
  for (const span of spans.toSorted((a, b) => a.start - b.start)) addJoiningOverlap(joined, span)
  return joined
}

function addJoiningOverlap(spansInOrder: TextSpan[], span: TextSpan) {
  const last = spansInOrder.at(-1)
  if (last && span.start < last.end) last.end = Math.max(last.end, span.end)
  else spansInOrder.push(span)
}

const LONE_SURROGATES = /\p{Surrogate}/gu
const REPLACEMENT_CHARACTER = String.fromCodePoint(0xfffd)
const PLAIN_SECRET = /^[A-Za-z0-9._-]+$/
const HAS_LIKE_META = /[\\_%]/
const LIKE_META = /[\\_%]/g

const likeEscaped = (value: string) => value.replace(LIKE_META, '\\$&')

function likeEscapedForms(secret: string): string[] {
  if (!HAS_LIKE_META.test(secret)) return []
  const escaped = likeEscaped(secret)
  const forms = [escaped, jsonStringBody(escaped)]
  if (secret.includes("'")) {
    const sqlDoubled = escaped.replaceAll("'", "''")
    forms.push(sqlDoubled, jsonStringBody(sqlDoubled))
  }
  return forms
}

function secretForms(secret: string): string[] {
  if (PLAIN_SECRET.test(secret)) return [secret, ...likeEscapedForms(secret)]
  const asARequestSendsIt = secret.replace(LONE_SURROGATES, REPLACEMENT_CHARACTER)
  const jsonEscaped = jsonStringBody(secret)
  const sqlEscaped = secret.includes("'")
    ? [
        secret.replaceAll("'", "''"),
        secret.replaceAll("'", "\\'"),
        ...(secret.includes('\\') ? [secret.replaceAll('\\', '\\\\').replaceAll("'", "\\'")] : []),
      ]
    : []
  return [
    secret,
    asARequestSendsIt,
    encodeURIComponent(asARequestSendsIt),
    formEncoded(secret),
    pathEncoded(secret),
    pathEncoded(asARequestSendsIt),
    jsonEscaped,
    jsonStringBody(jsonEscaped),
    ...sqlEscaped,
    ...likeEscapedForms(secret),
  ]
}

const formEncoded = (value: string) => new URLSearchParams({ value }).toString().slice('value='.length)

const jsonStringBody = (value: string) => JSON.stringify(value).slice(1, -1)

const URI_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)[^\s/?#]*@/gi

const QUERY_PASSWORD = /([?&]\w*password=)[^&#\s]*/gi

const PAIR_PASSWORD = /(?<![?&\w])(\w*password\s*=\s*)(?:'(?:\\.|[^'\\])*'?|\S+)/gi

const ACCESS_TOKEN = /()etlo(?:\\{1,2})?_mcp(?:\\{1,2})?_(?:\\{1,2}_|[A-Za-z0-9_-]){8,}/g

const PASSWORD_HINT = /password/i

function collectMatches(text: string, pattern: RegExp, shownAfterLen: number, spans: TextSpan[] | undefined) {
  for (const match of text.matchAll(pattern)) {
    const [whole, shownBefore = ''] = match
    spans ??= []
    spans.push({
      start: match.index + shownBefore.length,
      end: match.index + whole.length - shownAfterLen,
    })
  }
  return spans
}

function appendPasswordSpans(text: string, spans: TextSpan[] | undefined): TextSpan[] | undefined {
  if (text.includes('://') && text.includes('@')) {
    spans = collectMatches(text, URI_PASSWORD, 1, spans)
  }
  if (PASSWORD_HINT.test(text)) {
    spans = collectMatches(text, QUERY_PASSWORD, 0, spans)
    spans = collectMatches(text, PAIR_PASSWORD, 0, spans)
  }
  if (text.includes('etlo')) {
    spans = collectMatches(text, ACCESS_TOKEN, 0, spans)
  }
  return spans
}

// oxlint-disable-next-line no-control-regex -- a path escapes control characters, so the mask must too
const PATH_ESCAPED = /[\u0000- "#<>?^`{}\u007F-\uD7FF\uE000-\u{10FFFF}]/gu

function pathEncoded(value: string) {
  return value.replace(PATH_ESCAPED, (char) => encodeURIComponent(char))
}
