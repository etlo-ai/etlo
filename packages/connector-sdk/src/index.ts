export { buildColumnBatchFromStrings, type TextColumnSpec } from './columnar-builder.ts'
export { decodeWireTextSlice, wireBatchToRecords, wireCellValue } from './columnar-records.ts'
export {
  ColumnarFrameReader,
  decodeColumnarFrame,
  encodeColumnarFrame,
  encodeColumnarPipeFrame,
  type PipeFrame,
  type WireColumn,
  type WireColumnBatch,
  type WireColumnData,
} from './columnar-wire.ts'
export {
  dialFailed,
  dialFailureOf,
  hostKeyRefused,
  maskedTest,
  requirePassed,
  stagedTest,
  withReadiness,
  type ConnectionStage,
  type ConnectionTest,
  type ReadinessLack,
  type SourceReadiness,
  type StatementToApprove,
  type TestStages,
} from './connection-test.ts'
export {
  DELETED_FIELD,
  ParentFailed,
  RepairNeeded,
  SignInNeeded,
  defineConnector,
  findOptionField,
  isParentFailed,
  isRepairNeeded,
  isSignInNeeded,
  noDial,
  optionFieldKeys,
  parentFailedMessage,
  parentFailureOf,
  type Account,
  type ArchiveLimits,
  type BrowserPage,
  type ColumnType,
  type ConfigField,
  type Connector,
  type ConnectorContext,
  type DatabaseTable,
  type DecimalType,
  type Dial,
  type DialAddress,
  type DiscoverRequest,
  type Estimate,
  type ExtractedPage,
  type JsonSchemaProperty,
  type JsonType,
  type LandedName,
  type LandedNames,
  type LeftInSource,
  type OptionList,
  type OptionsRequest,
  type PageVisit,
  type ParentFailure,
  type Partition,
  type PartitionKind,
  type ReadMessage,
  type ReadRequest,
  type ReadinessRequest,
  type ReplicaIdentity,
  type ReplicationApproval,
  type ReplicationNames,
  type ResponseShape,
  type SchemaEvolution,
  type SelectorExtraction,
  type ShapeChange,
  type SnapshotFrom,
  type SourceRead,
  type SourceReadMessage,
  type SourceReadRequest,
  type StreamExpectations,
  type StreamSchema,
  type StructuredListField,
  type TableKind,
  type TraceEvent,
} from './contract.ts'
export { ACCESS_TOKEN_PREFIX, createRedactor, errorMessage, redact } from './redact.ts'
export { HttpError, connectionFailed, request, waitFor } from './request.ts'
export { MIN_MASKED_VALUE, maskBody, maskDeep, maskJwts } from './masking.ts'
export {
  DEFAULT_COMMUNITY_AUTHOR,
  communityHandleProblem,
  communitySlugOf,
  communitySlugProblem,
  communityUrlPath,
  formatCommunityId,
  isCommunityAuthor,
  isCommunityId,
  normalizeCommunityAuthor,
  normalizeCommunitySlug,
  parseCommunityId,
} from './community/id.ts'
export type { CommunityWriter } from './community/publish.ts'
export {
  COMMUNITY_PREFIX,
  HANDLES_PREFIX,
  baseUrlOf,
  communityHandleKey,
  communityKeys,
  versionIsNewer,
} from './community/keys.ts'
export type {
  AcceptedPublication,
  CommunityIndex,
  CommunityIndexEntry,
  CommunityRecord,
  HeldConnector,
} from './community/formats.ts'
export type { SpecFacts, SpecProblem, StreamScripts } from './declarative/interpreter.ts'
export {
  decimalShape,
  isDecimalType,
  scaledDecimal,
  type DecimalRounding,
  type DecimalShape,
} from './decimals.ts'
export { epochMs, formatDuration } from './duration.ts'
export {
  addressName,
  dialed,
  hostAllowed,
  hostName,
  hostNames,
  normalizeHost,
  type DialHost,
  type HostRule,
} from './declarative/host-rules.ts'
export {
  containsSecretName,
  formatClashNote,
  landedOf,
  maskSecretName,
  pinWarehouseNames,
  secretNamed,
  type WarehouseNames,
} from './landed-names.ts'
export { misfit, misfitsOf, type Misfit } from './misfits.ts'
export { canonicalJson, isRawJson, parsePreservingNumbers, rawJson, rawJsonText } from './raw-json.ts'
export {
  columnName,
  evolveStreamLayout,
  normalizeStream,
  normalizeStreams,
  type StreamLayout,
  type TableLayout,
} from './normalize.ts'
export { INTEGER_TEXT, decimalNumber, roundHalfAway } from './numbers.ts'
export {
  ALL_OPTIONS,
  checkStream,
  fieldDefault,
  isAllOptions,
  listValues,
  parentNames,
} from './declarative/partitions.ts'
export type { PlannedRequest } from './declarative/planned-requests.ts'
export { EVOLVE_EXTRA_COLUMN, MAX_EVOLVED_COLUMNS, widenColumnType } from './declarative/schema-evolve.ts'
export {
  CommittedStates,
  keepCredential,
  localSession,
  type CallContext,
  type CallHooks,
  type SessionCalls,
  type SessionContextOptions,
  type SessionLimits,
} from './session.ts'
export { isSnapshotDays, snapshotDaysFrom, type SnapshotDays } from './snapshot-days.ts'
export { changeNotesSince, type ChangeNote, type TableSnapshot } from './community/change-notes.ts'
export {
  CONNECTOR_CATEGORIES,
  configFieldsOf,
  scriptsNamed,
  syncedStreams,
  templateDefaultSelected,
  type ConnectorCategory,
  type NamedScript,
} from './declarative/spec-helpers.ts'
export type { ConnectorSpec, ConnectorSpecInput, StreamSpec } from './declarative/spec.ts'
export { testLimits, testSession, type ConnectorTestResult, type StreamTestResult } from './testing.ts'
export { timestampMicros } from './timestamps.ts'
export type { ConnectionStringFormat } from './connection-string.ts'
export { TLS_FIELDS, isLocalHost, type TlsSetting } from './tls-settings.ts'
export {
  BASTION_HOST,
  CONNECT_KEY,
  SSH_PASSPHRASE_KEY,
  SSH_PASSWORD_KEY,
  TUNNEL_FIELDS,
  dialRouteOf,
  throughATunnel,
  type Tunnel,
} from './tunnel-settings.ts'
export { fieldShown } from './shown-fields.ts'
export { dialedInStages } from './dial-stages.ts'
