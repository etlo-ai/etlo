import { z } from 'zod'
import { id, text } from './spec-primitives.ts'

const fieldOptionsSchema = z
  .object({
    values: z
      .array(
        z.object({
          value: z.string().min(1).describe('What the setting holds when this option is chosen.'),
          label: z.string().optional().describe('What the form shows for it; the value when left out.'),
        }),
      )
      .min(1)
      .optional()
      .describe(
        'Options written in the spec, each { "value": "deal", "label": "Deals" } (label optional), listed before the ' +
          "stream's, e.g. an API's standard object types, with its custom ones from the stream.",
      ),
    stream: id(
      'The option stream: a hidden stream whose records are options, one per value, e.g. the repositories the token ' +
        "can access. It may read secrets and settings without options, never another field's options.",
    ).optional(),
    value: text(
      "Each record's option value (template over record, as computed fields read it), e.g. " +
        '"{{ record.full_name }}". Needs stream; a record with no value gives no option.',
    ).optional(),
    label: text(
      'What the form shows for each record (template over record), e.g. "{{ record.name }}"; the value when left out.',
    ).optional(),
  })
  .meta({
    id: 'FieldOptions',
    description:
      "Where a setting's values come from, so the form offers a choice instead of asking the user to type an id: " +
      'values written in the spec, the records of a stream, or both, in that order. A string field with options is ' +
      'one choice; a list field with options is several, or All, the default, which a sync reads as every option ' +
      'listed at that sync, so one created later is picked up; a selection is synced as stored.',
  })

export const accountSchema = z
  .object({
    stream: id(
      'A hidden stream with single that reads the account the credential belongs to, e.g. a /user or /me endpoint.',
    ),
    id: text(
      'The account\'s stable id (template over record), e.g. "{{ record.id }}": a later credential for another id ' +
        'is refused, since it belongs to a new source.',
    ),
    label: text('How the form names the account (template over record), e.g. "{{ record.login }}".'),
  })
  .meta({
    id: 'Account',
    description:
      'The account a credential belongs to, for an API with a "me" or account endpoint. Reading it checks the ' +
      'credential, shows "Connected as" with its label, and guards a source against a credential for another ' +
      "account. Templates elsewhere can't read it.",
  })

const structuredListFieldSchema = z
  .object({
    key: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
      .describe('Key on each entry object, e.g. name, level, dimensions or metrics.'),
    label: text('Shown in each entry card of the settings form.'),
    type: z
      .enum(['string', 'number', 'boolean', 'list'])
      .describe(
        'One-level flat sub-field type: string, number, boolean or list. Never secret and never a nested structured_list.',
      ),
    default: z
      .boolean()
      .optional()
      .describe(
        'For a boolean sub-field: whether it starts ticked; unticked when left out. Other types take no default.',
      ),
    required: z.boolean().optional().describe('Each entry must set this sub-field; left out means optional.'),
    unique: z
      .boolean()
      .optional()
      .describe(
        'For a string or number sub-field: every entry in the structured list must hold a distinct value, e.g. report name.',
      ),
    description: z
      .string()
      .max(160)
      .optional()
      .describe('One sentence under the sub-field input, at most 160 characters.'),
    placeholder: z.string().optional().describe('Example value shown in the empty sub-field.'),
    options: fieldOptionsSchema
      .optional()
      .describe(
        'For a string or list sub-field: the values the form offers (static values, a live option stream, or both).',
      ),
  })
  .refine((field) => field.default === undefined || field.type === 'boolean', {
    message: 'only a boolean setting takes a default; a text setting shows its example as the placeholder',
    path: ['default'],
  })
  .refine((field) => field.unique !== true || field.type === 'string' || field.type === 'number', {
    message: 'only a string or number sub-field can be unique',
    path: ['unique'],
  })
  .meta({
    id: 'StructuredListField',
    description: 'One flat sub-field inside each entry of a structured_list setting.',
  })

export const configFieldSchema = z
  .object({
    key: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
      .describe('Referenced as {{ config.key }}, or {{ secrets.key }} for a secret.'),
    label: text('Shown in the settings form.'),
    type: z
      .enum(['string', 'number', 'secret', 'list', 'boolean', 'structured_list'])
      .describe(
        'string or number: a plain setting. secret: a credential, kept in the system keychain and never shown to the agent. ' +
          "list: several strings, entered one per line or picked from options; only usable as a list partition's (or " +
          "union source's) config, never for secrets. boolean: a yes or no, shown as a checkbox; expressions read it " +
          "as true or false, e.g. \"{{ config.include_archived ? 'all' : 'active' }}\", and a param that is just " +
          '"{{ config.flag }}" is sent as true or false, never left out. structured_list: repeatable entries of flat ' +
          'sub-fields (string, number, boolean or list), e.g. custom reports; needs itemLabel and fields.',
      ),
    default: z
      .boolean()
      .optional()
      .describe(
        'For a boolean: whether it starts ticked; unticked when left out. Other types take no default.',
      ),
    required: z
      .boolean()
      .optional()
      .describe('The form requires a value, and marks a setting without this as optional on its own.'),
    description: z
      .string()
      .max(160)
      .optional()
      .describe(
        'One sentence under the input, at most 160 characters: what to enter, or what leaving it empty means. ' +
          "Nothing the label, the placeholder or the step's detail already says.",
      ),
    placeholder: z.string().optional().describe('Example value shown in the empty field.'),
    options: fieldOptionsSchema
      .optional()
      .describe(
        'For a string or list field: the values the form offers. With setup steps, the field goes in a later ' +
          'step than every secret its option stream reads, so the options load once those are in.',
      ),
    itemLabel: z
      .string()
      .min(1)
      .optional()
      .describe(
        'For a structured_list: singular label for one entry, e.g. "Custom report", shown on the "+ Add <itemLabel>" button.',
      ),
    fields: z
      .array(structuredListFieldSchema)
      .min(1)
      .optional()
      .describe(
        'For a structured_list: one-level flat sub-fields of each entry (string, number, boolean or list; never secret or nested structured_list).',
      ),
  })
  .refine((field) => field.default === undefined || field.type === 'boolean', {
    message: 'only a boolean setting takes a default; a text setting shows its example as the placeholder',
    path: ['default'],
  })
  .refine((field) => field.type !== 'structured_list' || field.itemLabel !== undefined, {
    message: 'a structured_list setting needs itemLabel, e.g. "Custom report"',
    path: ['itemLabel'],
  })
  .refine((field) => field.type !== 'structured_list' || field.fields !== undefined, {
    message: 'a structured_list setting needs fields, at least one flat sub-field',
    path: ['fields'],
  })
  .refine((field) => field.type === 'structured_list' || field.itemLabel === undefined, {
    message: 'only a structured_list setting takes itemLabel',
    path: ['itemLabel'],
  })
  .refine((field) => field.type === 'structured_list' || field.fields === undefined, {
    message: 'only a structured_list setting takes fields',
    path: ['fields'],
  })
  .meta({ id: 'ConfigField', description: 'A setting the user fills in when adding a source.' })

const setupStepSchema = z
  .object({
    title: z
      .string()
      .min(1)
      .max(60)
      .describe('What to do, as a short instruction, e.g. "Create a personal API key".'),
    url: z
      .url({ protocol: /^https$/ })
      .optional()
      .describe('The page the step starts on, opened from a button that shows its host.'),
    path: z
      .array(z.string().min(1).max(40))
      .optional()
      .describe(
        'Where to click from there, one menu, tab or button per entry, e.g. ["Settings", "API", "Create key"]. ' +
          'Only the labels the tool shows; leave it out rather than guess them.',
      ),
    detail: z
      .string()
      .min(1)
      .max(240)
      .optional()
      .describe(
        'What to choose or copy on that page, in one sentence of Markdown, two at most. Not what the fields ' +
          'under it explain themselves.',
      ),
    permissions: z
      .array(z.string().min(1).max(40))
      .optional()
      .describe(
        'Scopes or permissions to grant, as the tool labels them, e.g. "Issues: read", at most 40 characters each. ' +
          'Shown as badges.',
      ),
    fields: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Keys of the config fields the step fills in, shown inside it: what its page yields (a credential; an ' +
          "OAuth client's id and secret), or one setting for a step without a page. Each field belongs to one " +
          'step at most; the rest are shown after the steps.',
      ),
  })
  .meta({
    id: 'SetupStep',
    description:
      'One thing the user does to add a source, shown on its own: a page of the tool to open, or one setting to enter.',
  })

export const setupSchema = z
  .object({
    intro: z
      .string()
      .min(1)
      .max(160)
      .optional()
      .describe('One sentence before the steps: what kind of credential it is, and whose access it carries.'),
    steps: z
      .array(setupStepSchema)
      .min(1)
      .max(6)
      .describe(
        'In the order the user does them, one per page they visit or setting they enter; never several settings ' +
          'in one step.',
      ),
    notes: z
      .array(z.string().min(1).max(240))
      .default([])
      .describe(
        'What only some users run into, a sentence each: an admin approval, an SSO authorization, a setting that ' +
          "turns keys off. Shown folded under the steps; how syncs behave doesn't belong here.",
      ),
  })
  .meta({
    id: 'Setup',
    description:
      "The add source form, as steps with the settings' inputs inside them: where in the tool to get each " +
      'credential and which permissions it needs. The user reads it one step at a time while clicking through ' +
      'the tool, so every text is short and plain, and nothing is said twice. For an OAuth API, the steps create the OAuth client (the redirect ' +
      'URI to enter) and authorize it once for the refresh token, since the user brings their own client; for a ' +
      'signed JWT, they create the key, grant it access and say which file or value to paste.',
  })

export { CONNECTOR_CATEGORIES } from './spec-helpers.ts'

const MAX_ICON_BYTES = 16_384

export const iconSchema = z
  .string()
  .max(MAX_ICON_BYTES)
  .regex(/^\s*<svg[\s>]/, 'an <svg> element')
  .describe(
    `The API's logo as SVG markup, one <svg> element with a viewBox, at most ${MAX_ICON_BYTES / 1024} KB. Shown as an ` +
      'image, so scripts and external references in it never load.',
  )

export const changeNoteSchema = z
  .object({
    version: z
      .string()
      .regex(/^\d+\.0\.0$/, 'a major version, e.g. 2.0.0')
      .describe('The major version that made the change, e.g. 2.0.0.'),
    note: z
      .string()
      .min(1)
      .describe(
        'What went or was renamed, and what to read instead, for someone whose models broke, e.g. ' +
          '"issue.title is now issue.name; the issue_label table is no longer synced."',
      ),
  })
  .meta({ id: 'ChangeNote', description: "A major version's change to the tables a connector lands." })
