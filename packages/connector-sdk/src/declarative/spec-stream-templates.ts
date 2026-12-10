import { z } from 'zod'
import { id, text } from './spec-primitives.ts'
import { sharedStreamFields, type StreamSpec } from './spec-streams.ts'

const streamTemplateFromStreamSchema = z
  .object({
    type: z.literal('stream'),
    stream: id(
      'Hidden discovery stream whose records instantiate one stream each, e.g. object_schema or sheet_tab.',
    ),
  })
  .describe('Instantiates one stream per record of a hidden discovery stream.')

const streamTemplateFromConfigSchema = z
  .object({
    type: z.literal('config'),
    key: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
      .describe(
        'Key of a structured_list setting whose entries instantiate one stream each, e.g. custom_reports.',
      ),
  })
  .describe('Instantiates one stream per entry of a structured_list config field.')

const streamTemplateFromSchema = z
  .discriminatedUnion('type', [streamTemplateFromStreamSchema, streamTemplateFromConfigSchema])
  .meta({
    id: 'StreamTemplateFrom',
    description:
      'Where a stream template reads its items from: either a hidden discovery stream ("stream") or a ' +
      'structured_list config setting ("config").',
  })

export const streamTemplateSchema = z
  .object({
    id: id('Template id, unique in the spec, e.g. custom_object or custom_report.'),
    from: streamTemplateFromSchema,
    defaultSelected: z
      .boolean()
      .optional()
      .describe(
        'Whether newly instantiated streams default to syncing (true, opt-out) or unselected (false, opt-in). ' +
          'Required when from.type is "stream"; defaults to true when from.type is "config".',
      ),
    name: text(
      "Template computing each instantiated stream's base name from item and config (never secrets), e.g. " +
        '"{{ item.name }}". Normalized to singular snake_case and pinned across syncs.',
    ),
    sourceId: text(
      'Template computing the stable upstream identifier for sourceNames.stream from item and config (never secrets), ' +
        'e.g. "{{ item.objectTypeId }}" or "{{ item.sheetId }}". Keeps landed table names pinned across upstream renames.',
    ),
    path: text(
      'Path appended to baseUrl (template over item, config, partition and discovered; never secrets), ' +
        'e.g. /crm/v3/objects/{{ item.objectTypeId }}.',
    ).optional(),
    ...sharedStreamFields,
  })
  .meta({
    id: 'StreamTemplate',
    description:
      'Instantiates zero or more synced HTTP streams at discover time from a hidden discovery stream or a ' +
      'structured_list config field. Expressions read item alongside config and partition (never secrets).',
  })

export type StreamTemplateSpec = z.infer<typeof streamTemplateSchema>

export { templateDefaultSelected } from './spec-helpers.ts'

export function templateAsStream(template: StreamTemplateSpec, name: string): StreamSpec {
  const { id: _id, from: _from, defaultSelected: _defaultSelected, sourceId: _sourceId, ...stream } = template
  return { ...stream, name }
}
