import { z } from 'zod'
import { positiveDuration, templates, text } from './spec-primitives.ts'

const DEFAULT_EXPORT_INTERVAL = 'PT2S'
const DEFAULT_EXPORT_MAX_INTERVAL = 'PT30S'
const DEFAULT_EXPORT_TIMEOUT = 'PT30M'
export const MAX_EXPORT_TIMEOUT_MS = 2 * 60 * 60 * 1000
const DEFAULT_EXPORT_TTL = 'PT6H'

export const EXPORT_CREATE_SCOPES = ['window', 'cursor', 'discovered']
export const EXPORT_POLL_SCOPES = ['job', 'jobHeaders', 'window', 'discovered']
export const EXPORT_RESPONSE_SCOPES = ['response', 'headers', 'window']
export const EXPORT_RESULT_SCOPES = ['export', 'exportHeaders']

const durationField = (description: string) =>
  z
    .string()
    .refine(positiveDuration, 'an ISO 8601 duration in weeks, days, hours, minutes or seconds, e.g. PT30S')
    .describe(description)

const statusScalar = z.union([z.string(), z.number(), z.boolean()])

const statusValuesSchema = z.union([statusScalar, z.array(statusScalar).min(1)])

export type ExportStatusValues = z.infer<typeof statusValuesSchema>

const exportRequestFields = {
  params: templates(
    'Query parameters for this request (templates). One whose expression gives no value is left out. ' +
      'Never a secret: auth sends a credential, and its extra a second one.',
  ),
  headers: templates(
    'Extra request headers for this request (templates). Never a secret: auth sends a credential, and its extra a second one.',
  ),
  body: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'JSON request body, for POST; sent as application/json. String values anywhere in it are templates. ' +
        'Never a secret: auth sends a credential, and its extra a second one.',
    ),
}

const exportCreateSchema = z
  .strictObject({
    method: z
      .enum(['GET', 'POST'])
      .default('POST')
      .describe('HTTP method for starting the export job. Default "POST".'),
    path: text('Path appended to baseUrl (template) that creates the export job, e.g. /v1/exports.'),
    ...exportRequestFields,
  })
  .describe(
    'Request that starts the export job, run once per partition and window. Templates read config, partition, ' +
      'window, cursor and discovered, never secrets. If its response already satisfies done or empty, polling is skipped.',
  )

const exportPollSchema = z
  .strictObject({
    method: z
      .enum(['GET', 'POST'])
      .default('GET')
      .describe('HTTP method for polling the export job. Default "GET".'),
    path: text(
      'Path appended to baseUrl (template) that polls the export job, e.g. /v1/exports/{{ job.id }}.',
    ),
    ...exportRequestFields,
  })
  .describe(
    'Request that polls the export job until it finishes. Templates read job (the create response body), ' +
      'jobHeaders (by lowercase name), config, partition, window and discovered, never secrets.',
  )

export const exportSchema = z
  .strictObject({
    create: exportCreateSchema,
    poll: exportPollSchema,
    status: z
      .string()
      .min(1)
      .describe(
        'Dot path or {{ }} expression reading the job status from the create or poll response, e.g. "status" or ' +
          '"{{ response.data.state }}". Never reads secrets.',
      ),
    done: statusValuesSchema.describe(
      'Status value or list of values meaning the export job is ready to read, e.g. "DONE" or ["DONE", "COMPLETED"].',
    ),
    empty: statusValuesSchema
      .optional()
      .describe(
        'Optional status value or list of values meaning the export job completed with no data; finishes that ' +
          'partition or window cleanly with zero records.',
      ),
    emptyOnMissingUrl: z
      .boolean()
      .default(false)
      .describe(
        'When true, a done export whose resolved file.url is missing, null or empty finishes that partition or ' +
          'window cleanly with zero records instead of failing.',
      ),
    failed: statusValuesSchema
      .optional()
      .describe(
        'Optional status value or list of values meaning terminal failure; fails the read immediately without ' +
          'waiting for timeout.',
      ),
    error: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Optional dot path or {{ }} expression extracting the failure message from a failed job response ' +
          '(redacted before reporting). Never reads secrets.',
      ),
    interval: durationField(
      `Initial poll delay (ISO 8601 duration, default "${DEFAULT_EXPORT_INTERVAL}"), backing off up to maxInterval ` +
        'and honouring HTTP Retry-After.',
    ).default(DEFAULT_EXPORT_INTERVAL),
    maxInterval: durationField(
      `Maximum poll backoff delay (ISO 8601 duration, default "${DEFAULT_EXPORT_MAX_INTERVAL}").`,
    ).default(DEFAULT_EXPORT_MAX_INTERVAL),
    timeout: durationField(
      `Maximum wall time spent polling one export job (ISO 8601 duration, default "${DEFAULT_EXPORT_TIMEOUT}", at most "PT2H").`,
    ).default(DEFAULT_EXPORT_TIMEOUT),
    jobId: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Optional dot path or {{ }} expression extracting the job identifier from the create response for ' +
          'tracing and resumable polling. Never reads secrets.',
      ),
    ttl: durationField(
      `How long a checkpointed in-flight export job stays resumable across sync runs (ISO 8601 duration, default "${DEFAULT_EXPORT_TTL}").`,
    ).default(DEFAULT_EXPORT_TTL),
  })
  .meta({
    id: 'ExportJob',
    description:
      'Asynchronous export job prepare phase (create then poll) run once per partition and window before the ' +
      'stream reads. Exposes the completed response body as export and lowercase headers as exportHeaders to ' +
      'path, params, headers, body, file.url and file.urls. Polling reports wait deadlines so the stall watchdog ' +
      'counts it as waiting, checkpoints in-flight job ids when jobId is set so interrupted syncs resume within ' +
      'ttl, and refreshes an expired download URL once on pre-first-byte 401/403. Only with transport "http", ' +
      'and mutually exclusive with script.',
  })

export type ExportJobSpec = z.infer<typeof exportSchema>
export type ExportRequestSpec = ExportJobSpec['create']
