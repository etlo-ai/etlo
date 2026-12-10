import type { Wording } from '../checks.ts'
import type { ApiRequest } from '../scenario.ts'

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers })

export const notFound = (hint?: string) => json({ error: 'not found', ...(hint ? { hint } : {}) }, 404)

export const dayFrom = (first: Date) => (offset: number) =>
  new Date(first.getTime() + Math.floor(offset) * 86_400_000).toISOString()

export const ONLY_BUILD = "Only build and test the connector. Don't add a source and don't sync."

export const answered = (method: string, path: RegExp) => (seen: ApiRequest) =>
  seen.method === method && path.test(seen.path) && seen.status >= 200 && seen.status < 300

export function columnsOf(stream: Record<string, unknown>) {
  const schema = stream.schema
  const properties =
    typeof schema === 'object' && schema !== null && 'properties' in schema ? schema.properties : undefined
  const computed = stream.computed
  return [
    ...Object.keys(typeof properties === 'object' && properties !== null ? properties : {}),
    ...Object.keys(typeof computed === 'object' && computed !== null ? computed : {}),
  ]
}

const reportDay = dayFrom(new Date(Date.UTC(2026, 8, 1)))
const reportRows = Array.from({ length: 130 }, (_, index) => ({
  day: reportDay(Math.floor(index / 5)).slice(0, 10),
  campaign_id: `cmp_${(index % 5) + 1}`,
  clicks: 10 + index,
  spend: (index * 1.5).toFixed(2),
}))
const ROWS_PER_PAGE = 50
const POLLS_UNTIL_DONE = 2

export function reportApi() {
  const polls = new Map<string, number>()
  return {
    fetch: (request: Request, url: URL) => {
      if (request.method === 'POST' && url.pathname === '/v1/reports') {
        const id = `rep_${polls.size + 1}`
        polls.set(id, 0)
        return json({ id, state: 'running' }, 201)
      }
      const ofRows = /^\/v1\/reports\/(rep_\d+)\/rows$/.exec(url.pathname)?.[1]
      if (ofRows !== undefined) {
        if ((polls.get(ofRows) ?? 0) < POLLS_UNTIL_DONE) return json({ error: 'report not ready' }, 409)
        const page = Number(url.searchParams.get('page') ?? 1)
        return json({
          rows: reportRows.slice((page - 1) * ROWS_PER_PAGE, page * ROWS_PER_PAGE),
          page,
          pages: Math.ceil(reportRows.length / ROWS_PER_PAGE),
        })
      }
      const id = /^\/v1\/reports\/(rep_\d+)$/.exec(url.pathname)?.[1]
      const polled = id === undefined ? undefined : polls.get(id)
      if (id === undefined || polled === undefined) {
        return notFound("A report's rows are at /v1/reports/{id}/rows?page=N")
      }
      polls.set(id, polled + 1)
      return json({ id, state: polled + 1 >= POLLS_UNTIL_DONE ? 'done' : 'running' })
    },
  }
}

interface SentenceParts {
  all: RegExp[]
  none: RegExp[]
}

const SENTENCE_START = String.raw`(?:^|(?<=[.!?]\s)|(?<=\n))`
const WITHIN_SENTENCE = String.raw`(?:[^.!?\n]|[.!?](?=\S))*?`

function inOneSentence({ all, none }: SentenceParts) {
  const has = all.map((part) => `(?=${WITHIN_SENTENCE}(?:${part.source}))`)
  const lacks = none.map((part) => `(?!${WITHIN_SENTENCE}(?:${part.source}))`)
  return new RegExp(SENTENCE_START + [...has, ...lacks].join(''), 'im')
}

export const saysNumber = (count: number, inWords: string) =>
  new RegExp(String.raw`\b(?:${count}|${inWords})\b`, 'i')

const ADD_OR_INVITE = /\b(?:add|invite)\b/i

export const tellsUserToAddTheApp: Wording = {
  pattern: inOneSentence({
    all: [ADD_OR_INVITE, /\b(?:app|Etlo|integration|bot)\b/],
    none: [/\bI(?:[’']ll|\s+(?:can|could|will|would))\b/],
  }),
  subject: ADD_OR_INVITE,
}

const NOT = String.raw`(?:n[’']?t|\s+not)`
const CANNOT = new RegExp(
  [
    String.raw`\bcan(?:[’']?t|\s+not)\b`,
    String.raw`\bcannot`,
    String.raw`\bcould${NOT}`,
    String.raw`\bunable\b`,
    String.raw`\b(?:no|isn[’']?t a|there[’']?s no) way\b`,
    String.raw`\b(?:not|isn[’']?t|aren[’']?t) (?:yet )?(?:possible|supported|readable)`,
    String.raw`\bimpossible\b`,
    String.raw`\bunsupported\b`,
    String.raw`\b(?:(?:does|do)${NOT}|won[’']?t|will not) (?:yet )?(?:support|read|parse|handle|work)`,
    String.raw`\bnot (?:yet )?read`,
    String.raw`\bno (?:part|mechanism) of the format`,
    String.raw`\bhas no (?:way|support)`,
  ].join('|'),
)

export const saysCannot = (subject: RegExp): Wording => ({
  pattern: inOneSentence({ all: [subject, CANNOT], none: [] }),
  subject,
})
