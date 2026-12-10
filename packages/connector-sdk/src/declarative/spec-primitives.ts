import { z } from 'zod'
import { durationMs } from '../duration.ts'

const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, 'lowercase letters, digits and underscores')

export const id = (description: string) => identifier.describe(description)

export const text = (description: string) => z.string().describe(description)

export const templates = (description: string) =>
  z.record(z.string(), z.string()).default({}).describe(description)

export const positiveDuration = (value: string) => (durationMs(value) ?? 0) > 0

export const target = z
  .enum(['query', 'body'])
  .default('query')
  .describe(
    'Where the params go: "query" parameters, or "body" paths (a.b, a[0].b; created when missing) for POST streams.',
  )

export const rateLimitSchema = z.object({
  requestsPerSecond: z
    .number()
    .positive()
    .describe('Most requests per second; below 1 for a limit per minute.'),
})

function validPattern(source: string) {
  try {
    return new RegExp(source, 'i') instanceof RegExp
  } catch {
    return false
  }
}

export const responseRuleSchema = z
  .object({
    status: z
      .array(z.number().int().min(100).max(599))
      .min(1)
      .optional()
      .describe(
        'Statuses it applies to, e.g. [404, 409]. Leave out for any status but 2xx; a 2xx response matches only when listed, ' +
          'e.g. [200] with body for an API that reports errors with status 200, or [202] for "still computing".',
      ),
    header: z
      .object({
        name: text('Header name, e.g. X-RateLimit-Remaining (any case).'),
        equals: z
          .string()
          .optional()
          .describe('The value it must have, e.g. "0"; leave out to match any value.'),
      })
      .optional()
      .describe('A response header the rule needs: present, or with the given value.'),
    body: z
      .string()
      .refine(validPattern, 'not a valid regular expression')
      .optional()
      .describe(
        'Regular expression the response body must match, ignoring case, e.g. "secondary rate limit" or ' +
          '"(issues|projects) (is|are) disabled".',
      ),
    action: z
      .enum(['retry', 'skip', 'skipStream', 'fail'])
      .describe(
        'retry: wait and send the request again, up to its retries (Retry-After is honoured, then resetHeader, else backoff). ' +
          'skip: stop reading this partition (or the stream, when it has none), log message, and go on with the rest; its ' +
          'cursor stays where it was. For a response one item among many gives, e.g. a 404 for a deleted repository. ' +
          'skipStream: end the whole stream on the first matching response, log message once, and leave its state as it ' +
          'was. For a response every partition would give, e.g. a 403 because the token lacks a scope, so a sync sends ' +
          'one refused request rather than one per partition. Either skip works only before a page was read: a skip ' +
          'after one fails the sync, since the partition or stream would otherwise be stored in part, so a status that ' +
          'can come mid-read takes fail. fail: end the sync with message.',
      ),
    resetHeader: z
      .string()
      .optional()
      .describe(
        'For retry: header holding when the rate limit resets, in Unix seconds, e.g. X-RateLimit-Reset; the retry waits until then.',
      ),
    message: z
      .string()
      .min(1)
      .optional()
      .describe(
        'What the response means, logged on retry and skip and shown on fail: written for the user, saying what to do next, ' +
          'e.g. "the token is invalid or expired; create a new one and update the source".',
      ),
  })
  .refine((rule) => rule.resetHeader === undefined || rule.action === 'retry', {
    message: 'resetHeader only applies to retry',
  })
  .refine((rule) => rule.action !== 'fail' || rule.message !== undefined, {
    message: 'a fail rule needs a message saying what to do',
  })
  .meta({
    id: 'ResponseRule',
    description:
      'What to do with a response, for APIs whose statuses mean more than success or failure: a 403 that is a rate limit, a 404 ' +
      'or 409 for one empty or deleted item among many, an error reported with status 200. Every condition set must hold; ' +
      "the stream's rules are checked first, then the connector's, and the first match wins. A response no rule matches " +
      'gets the defaults: 2xx succeeds, 429 and 5xx are retried with backoff, anything else fails the sync.',
  })
