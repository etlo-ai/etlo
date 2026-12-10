import { z } from 'zod'
import { id, text } from './spec-primitives.ts'

export const DEFAULT_MAX_PARTITIONS = 1_000
export const PARTITION_LIMIT = 10_000

const valueName = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/, 'letters, digits and underscores, starting with a letter')

const listConfig = z.string().optional().describe('Key of a config field of type "list" holding the values.')
const fixedValues = z
  .array(z.string().min(1))
  .min(1)
  .optional()
  .describe("Fixed values, when they aren't a setting.")
const parentStream = id(
  'The parent stream, another stream in this spec. It is read once per sync, however many streams use it.',
)

const parentPartition = z.object({
  type: z.literal('parent'),
  stream: parentStream,
  values: z
    .record(valueName, z.string())
    .refine((v) => Object.keys(v).length > 0, 'needs at least one value')
    .describe('Partition value name → dot path in each parent record, e.g. { "issue_number": "number" }.'),
  changedOnly: z
    .boolean()
    .optional()
    .describe(
      'Only the parent records changed since the last sync make partitions, e.g. jobs only for workflow runs updated ' +
        "since then. The parent is read incrementally from a cursor kept in this stream's state, so both streams need " +
        'incremental; partitions of unchanged parents keep their rows and cursors.',
    ),
})
const PARENT_PARTITION =
  'Once per record of another stream, e.g. a comment stream per issue. A partitioned parent passes its own partition ' +
  'values down too, so a grandchild sees both, and a chain can go several levels deep.'
const listPartition = z
  .object({
    type: z.literal('list'),
    name: valueName.describe('Partition value name, e.g. repository.'),
    config: listConfig,
    values: fixedValues,
  })
  .describe('Once per value of a list setting (config) or of fixed values; set exactly one of the two.')

export const partitionSchema = z
  .discriminatedUnion('type', [
    parentPartition.describe(PARENT_PARTITION),
    listPartition,
    z
      .object({
        type: z.literal('product'),
        of: z
          .array(
            z.discriminatedUnion('type', [
              parentPartition.omit({ changedOnly: true }).describe(PARENT_PARTITION),
              listPartition,
            ]),
          )
          .min(2)
          .describe('The partitions to combine, at least two. The first one varies slowest.'),
      })
      .describe(
        "Once per combination of one value from each of several partitions, e.g. each project's members one role at a " +
          'time (a parent and a list), or a report per account and report type (two lists). Every value needs a name ' +
          'of its own, including those a parent passes down. A stream under a parent that is itself under another ' +
          "parent needs no product: a parent partition passes its parent's values down, so only matching pairs are read.",
      ),
    z
      .object({
        type: z.literal('union'),
        name: valueName.describe('Partition value name every source fills in, e.g. repository.'),
        from: z
          .array(
            z.discriminatedUnion('type', [
              z
                .object({ type: z.literal('list'), config: listConfig, values: fixedValues })
                .describe('Values of a list setting (config) or fixed values; set exactly one of the two.'),
              z
                .object({
                  type: z.literal('parent'),
                  stream: parentStream,
                  path: text('Dot path to the value in each parent record, e.g. full_name.'),
                })
                .describe(
                  "One value per record of another stream; the parent's own partition values aren't passed down.",
                ),
            ]),
          )
          .min(1)
          .describe('The sources, read in order.'),
      })
      .describe(
        'Once per distinct value from several sources, e.g. the repositories a user named plus those of the organizations ' +
          'they named, listed through a parent stream. A value more than one source finds is read once.',
      ),
  ])
  .meta({
    id: 'Partition',
    description:
      "Runs the stream's request once per partition. Partition values are available as {{ partition.<name> }} in the " +
      "stream's path, params, headers and body, and are stored in columns of the same name (declare one in schema to pick its " +
      'type; otherwise it is a string). A non-empty primaryKey gets the partition columns prepended, so ids only need to be ' +
      'unique per partition. Each partition pages on its own (maxPages applies to each one) and keeps its own incremental cursor. ' +
      'A detail endpoint read once per record of its parent names the value <stream>_<key> (a database read per ' +
      'database_id): the key then holds the id twice, and child tables carry it once.',
  })
