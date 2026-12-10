export type PartitionFallbackReason =
  | 'parse-error'
  | 'unsafe-node'
  | 'cte-transform'
  | 'missing-column'
  | 'non-date-preserving'
  | 'missing-group-by'
  | 'unsupported-set-op'
  | 'partial-lineage'
  | 'self-join'

export type PartitionSafetyDiagnosis =
  | { safe: true; usesLocalTime: boolean }
  | { safe: false; reasons: PartitionFallbackReason[] }
