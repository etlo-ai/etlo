import {
  DYNAMIC_SCHEMA_CRM_EXAMPLE_SPEC,
  REPORT_BUILDER_EXAMPLE_SPEC,
  SCHEMA_EVOLVE_EXAMPLE_SPEC,
} from './reference-dynamic-examples.ts'
import { compactJson } from './reference-schema.ts'

export function dynamicSchemasSection() {
  return [
    'Choosing schemaFrom vs schemaDrift "evolve":',
    '- Use schemaFrom when the API has a metadata endpoint (CRM custom properties, Jira fields) or the columns come ' +
      'from user config or stream template item fields (metrics/dimensions in report builders). schemaFrom runs during ' +
      'discover(), merges discovered columns onto static schema.properties (static wins on conflicts), pins warehouse ' +
      'column names across syncs (suffixing clashes with _2, _3), caches shared metadata streams once per run, ' +
      'defaults to onShapeChange "read-again" so an upstream type change rebuilds cleanly while keeping dropped columns ' +
      'nullable, and exposes discovered.fields ({ source, column, type }[]) to request templates and stream scripts ' +
      '(so APIs like HubSpot or Jira can pass discovered field names in params or body).',
    '- Use schemaDrift: "evolve" when there is no schema metadata endpoint (schemaless event APIs, spreadsheets, ' +
      'arbitrary CSV exports). Unknown top-level fields become typed columns on their first non-null value (nested ' +
      'objects and arrays land as JSON), added live in DuckDB without buffering the sync. Evolved columns widen safely ' +
      'in place along a fixed lattice (BIGINT -> DOUBLE -> VARCHAR, DATE -> TIMESTAMP -> VARCHAR, BOOLEAN -> VARCHAR, ' +
      'mixed scalar and object/array -> JSON) across every write mode including append_history, recording every ' +
      'widening in the sync trace and run warnings. Explicitly declared columns in schema.properties never widen ' +
      '(misfits stay in _sync_errors). Evolved columns are capped at 500 per table, with overflow routed into _extra ' +
      'JSON so no data is lost.',
    '- On streams with schemaFrom or schemaDrift "evolve", schema.properties may be empty and primaryKey / ' +
      'incremental.cursorField validation runs at discover() and test_connector time.',
    `Worked example 1 — CRM custom properties (schemaFrom + discovered.fields + onShapeChange "read-again"):\n${compactJson(DYNAMIC_SCHEMA_CRM_EXAMPLE_SPEC)}`,
    `Worked example 2 — Schemaless API (schemaDrift "evolve", strict static base columns alongside evolved columns):\n${compactJson(SCHEMA_EVOLVE_EXAMPLE_SPEC)}`,
  ].join('\n\n')
}

export function streamTemplatesSection() {
  return [
    'Stream templates instantiate zero or more synced HTTP streams at discover() time from either a hidden discovery ' +
      'stream (from.type "stream": HubSpot custom objects, Airtable tables, Google Sheets tabs) or a structured_list ' +
      'config setting (from.type "config": custom report builders alongside regular static preset streams).',
    '- Streams may be empty when streamTemplates is non-empty. Every template expression reads item (the discovery ' +
      'record or structured_list entry) beside config, partition and discovered (never secrets).',
    '- Set defaultSelected explicitly on stream-fed templates: true (opt-out) when accounts have a few custom ' +
      'objects to sync by default, false (opt-in) when an account may have dozens of sheets or tables. Config-fed ' +
      'templates default to true.',
    "- sourceId pins each instantiated stream's landed table name across upstream renames; collisions with static " +
      'streams or other instances suffix with _2, _3. Templates are capped at 500 instantiated streams per connector. ' +
      'If a selected endpoint-discovered stream disappears upstream, discover() marks it unavailable so it fails alone ' +
      'while all other streams sync; removing a custom report or turning off a stream keeps its landed DuckDB table.',
    `Worked example — Standard preset stream plus custom report builder (structured_list with live sub-field options + streamTemplates):\n${compactJson(REPORT_BUILDER_EXAMPLE_SPEC)}`,
  ].join('\n\n')
}

export function structuredListSection() {
  return [
    'Structured list settings (type: "structured_list" on ConfigField) let users enter repeatable entries of flat ' +
      'sub-fields—such as custom reports with a name, level, dimensions and metrics—rendered as repeatable cards with ' +
      'an "+ Add <itemLabel>" button in Add Source and Source Settings.',
    '- Sub-fields are strictly one level deep (string, number, boolean or list; never secret and never a nested ' +
      'structured_list). Set unique: true on a string or number sub-field such as name when entries feed streamTemplates.',
    '- Any string or list sub-field may declare options using static values, a live option stream, or both; the form ' +
      'and test_connector load them once credentials are entered (addressed as "<listKey>.<subKey>").',
    '- Leave required unset on optional custom-report builders so the list starts empty and users who only want ' +
      'standard preset streams can connect without adding any entries. Pair with streamTemplates (topic stream_templates).',
  ].join('\n\n')
}
