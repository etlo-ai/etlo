import { z } from 'zod'
import { text } from './spec-primitives.ts'

const pageFieldSchema = z
  .union([
    z.string(),
    z
      .object({
        selector: z
          .string()
          .default('')
          .describe('CSS selector within the item, e.g. a.invoice; "" (the default) is the item itself.'),
        attribute: z
          .string()
          .min(1)
          .optional()
          .describe('Attribute read instead of the text, e.g. href or data-id.'),
        all: z
          .boolean()
          .optional()
          .describe(
            'When true, read every matching element into a list of strings instead of only the first.',
          ),
      })
      .refine((field) => field.attribute !== undefined || field.all === true, {
        message: 'set attribute or all: true (for a single text match, pass the selector string directly)',
      }),
  ])
  .describe(
    'A CSS selector within the item, whose first match gives its text, whitespace collapsed and trimmed, e.g. ' +
      'td.total; "" is the item itself. Or { selector, attribute, all } for an attribute or list of matches. ' +
      'A single-match selector matching nothing gives null; all: true gives [].',
  )

const pageLoadMoreSchema = z
  .object({
    selector: text('CSS selector of a non-form "Load more" button to click before extracting.'),
    maxClicks: z.number().int().min(1).max(50).default(10).describe('Maximum clicks before stopping.'),
    settleMs: z
      .number()
      .int()
      .min(100)
      .max(10_000)
      .default(1000)
      .describe('Milliseconds to wait for new items after each click.'),
  })
  .describe('Clicks a safe "Load more" button until no new items appear or maxClicks is reached.')

const pageScrollSchema = z
  .object({
    maxScrolls: z.number().int().min(1).max(50).default(10).describe('Maximum scroll steps before stopping.'),
    settleMs: z
      .number()
      .int()
      .min(100)
      .max(10_000)
      .default(800)
      .describe('Milliseconds to wait for new items after each scroll.'),
  })
  .describe('Scrolls to the bottom of the page until no new items load or maxScrolls is reached.')

const pageJsonScriptSchema = z
  .object({
    selector: text(
      'CSS selector of a <script> tag holding JSON, e.g. script#__NEXT_DATA__ or script[type="application/ld+json"].',
    ),
    all: z
      .boolean()
      .optional()
      .describe('When true, parse every matching <script> tag into a list instead of only the first.'),
  })
  .describe(
    'Extracts structured JSON from embedded <script> tag(s) on the page; use stream.records, fields, computed and schema as for a JSON response.',
  )

function checkPageSource(
  page: { items?: string; fields?: Record<string, unknown>; jsonScript?: unknown },
  ctx: z.RefinementCtx,
) {
  const hasSelectors = page.items !== undefined || page.fields !== undefined
  const hasJson = page.jsonScript !== undefined
  if (hasSelectors && hasJson) {
    ctx.addIssue({
      code: 'custom',
      path: ['jsonScript'],
      message: 'set either items + fields or jsonScript, not both',
    })
    return
  }
  if (!hasJson && (page.items === undefined || page.fields === undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: [page.items === undefined ? 'items' : 'fields'],
      message: 'page needs items and fields, or jsonScript',
    })
  }
}

function checkPageExpansion(
  page: { jsonScript?: unknown; loadMore?: unknown; scroll?: unknown },
  ctx: z.RefinementCtx,
) {
  if (page.loadMore && page.scroll) {
    ctx.addIssue({ code: 'custom', path: ['scroll'], message: 'set either loadMore or scroll, not both' })
  }
  if (page.jsonScript !== undefined && (page.loadMore || page.scroll)) {
    ctx.addIssue({
      code: 'custom',
      path: [page.loadMore ? 'loadMore' : 'scroll'],
      message: 'loadMore and scroll expand DOM items, so they need items + fields rather than jsonScript',
    })
  }
}

export const pageExtractionSchema = z
  .object({
    waitFor: z
      .string()
      .min(1)
      .optional()
      .describe(
        'CSS selector the page must match before it is read, e.g. table.invoices, for pages whose scripts render ' +
          'the list after loading; the read fails when the page never shows it.',
      ),
    items: text('CSS selector matching one element per record, e.g. table.invoices tbody tr.').optional(),
    fields: z
      .record(z.string(), pageFieldSchema)
      .refine((fields) => Object.keys(fields).length > 0, 'needs at least one field')
      .optional()
      .describe(
        'Raw record field → where in the item it is, e.g. { "id": "td.id", "total": "td.total" }. Every value ' +
          'is text (or list of text with all: true, or null), which schema types: "1,200" is no number, so a ' +
          "computed column cleans it, e.g. {{ $number($replace(record.total, ',', '')) }}.",
      ),
    jsonScript: pageJsonScriptSchema.optional(),
    loadMore: pageLoadMoreSchema.optional(),
    scroll: pageScrollSchema.optional(),
    next: z
      .string()
      .min(1)
      .optional()
      .describe(
        'CSS selector of the link to the next page, e.g. a[rel=next]; its href is read next, until a page has ' +
          'none. For pages numbered in the URL, leave it out and set pagination { "type": "page" } instead.',
      ),
  })
  .superRefine((page, ctx) => {
    checkPageSource(page, ctx)
    checkPageExpansion(page, ctx)
  })
  .meta({
    id: 'PageExtraction',
    description:
      'Reads a stream from the rendered page, either with CSS selectors (items + fields) or embedded <script> ' +
      'JSON (jsonScript). Only with transport "browser". Supports loadMore clicks, infinite scroll, next-link ' +
      'or numbered pagination, and partitions.',
  })

export const browserPostSchema = z
  .object({
    path: z
      .string()
      .regex(/^\/[^?#{}]*$/, 'a path as sent, starting with /, with no query and nothing to fill in')
      .describe(
        "The path the POST is sent to on one of hosts, as sent (baseUrl's path included), e.g. /api/search. " +
          'While the stream reads, a POST to any other path is refused, whether the stream or the page sends it.',
      ),
    reads: z
      .string()
      .min(1)
      .describe(
        'What the request reads, for the user approving it, e.g. "Searches invoices by date; changes nothing". ' +
          'Only a request that reads belongs here: never one that creates, sends or changes anything.',
      ),
  })
  .meta({
    id: 'BrowserPost',
    description:
      "A POST a stream may send while it reads. A browser connector's stream sends it once the user approved it " +
      'for that stream when adding a source, and until then it is refused; a stream with a script sends it when ' +
      'its script does.',
  })

const DEFAULT_PAGE_DELAY_MS = 1000
const MIN_PAGE_DELAY_MS = 250
const MAX_PAGE_DELAY_MS = 60_000

const signedInPageSchema = z.strictObject({
  page: text(
    'A page (template) only a signed-in visitor sees, e.g. https://app.example.com/account; its host must be ' +
      'among hosts. It may be the start page.',
  ),
  loginPath: z
    .string()
    .startsWith('/', 'a path, e.g. /login')
    .describe(
      'The path the site sends a signed-out visitor to, e.g. /login: the check fails when the page ends at a ' +
        'URL whose path starts with it.',
    ),
})

const signedInElementSchema = z.strictObject({
  page: text(
    'A page (template) that shows a signed-in visitor something a signed-out one never sees, e.g. ' +
      'https://app.example.com/account; its host must be among hosts. It may be the start page.',
  ),
  selector: z
    .string()
    .min(1)
    .describe(
      'A CSS selector only a signed-in visitor\'s page matches, e.g. "a.sign-out" or "#account-menu": the ' +
        'check fails when the page never shows it.',
    ),
})

const signedInRequestSchema = z.strictObject({
  request: text(
    'A path (template) relative to baseUrl that answers only a signed-in visitor, e.g. /api/me; it is sent ' +
      'with fetch from inside the start page.',
  ),
  status: z
    .array(z.number().int().min(100).max(599))
    .min(1)
    .default([200])
    .describe('The statuses that mean signed in; 200 unless set.'),
})

const signedInSchema = z
  .union([signedInPageSchema, signedInElementSchema, signedInRequestSchema], {
    error:
      'signedIn is a page with the loginPath a signed-out visitor ends at ({ page, loginPath }), a page with an ' +
      'element only a signed-in visitor sees ({ page, selector }), or a request with the statuses that mean ' +
      'signed in ({ request, status })',
  })
  .meta({
    id: 'SignedIn',
    description:
      "Declares that the site needs the user's own sign-in, and how a sync tells the session is still signed " +
      'in: a page that must not end at the sign-in page, a page that must show an element, or a request that ' +
      'must answer with a status. It runs ' +
      'as the connector check and before every sync; when it fails, the sync stops with "sign in again" and the ' +
      'user signs in in the app. Nothing stores, types or solves a password, code or CAPTCHA.',
  })

const HOST_NAME = /^(?=.*[a-z])[a-z0-9-]+(\.[a-z0-9-]+)*$/

export const browserSchema = z
  .object({
    startPage: text(
      'The page (template) a session opens before it sends anything, e.g. https://app.example.com/invoices; its ' +
        "host must be among hosts. Every request is sent with fetch from inside it, so the site's cookies and the " +
        'headers its own scripts add apply; a path is relative to baseUrl, as for an HTTP connector.',
    ),
    delayMs: z
      .number()
      .int()
      .min(
        MIN_PAGE_DELAY_MS,
        `at least ${MIN_PAGE_DELAY_MS} ms: a site should see one visitor, never a burst`,
      )
      .max(MAX_PAGE_DELAY_MS, `at most ${MAX_PAGE_DELAY_MS.toLocaleString('en')} ms`)
      .default(DEFAULT_PAGE_DELAY_MS)
      .describe(
        `Milliseconds between one page or request and the next, between ${MIN_PAGE_DELAY_MS} and ` +
          `${MAX_PAGE_DELAY_MS.toLocaleString('en')}. Leave it at the default unless the site asks for slower.`,
      ),
    signedIn: signedInSchema.optional(),
    scriptHosts: z
      .array(z.string().regex(HOST_NAME, 'a host name such as cdn.example.com, without https:// or a path'))
      .default([])
      .describe(
        'Hosts outside hosts whose scripts the pages need to render, e.g. cdn.example-cdn.com. Each loads scripts ' +
          'only, and only once the user confirmed it when adding a source. Images, styles, fonts and media from ' +
          'other hosts never load.',
      ),
  })
  .meta({
    id: 'Browser',
    description:
      'How a connector with transport "browser" reads a website: from inside a page of the site, opened in the ' +
      "app's browser, rather than by calling an API. Streams, paging, records and cursors work as for HTTP.",
  })
