export { RowsBehindCache } from './cache.ts'
export {
  checkRowsTargets,
  compileNarrowings,
  narrowable,
  pointsHaveRows,
  probeFirstPoint,
  rowsLegsOf,
  rowsMeta,
  withRowsBehind,
} from './meta.ts'
export { prepareRowsBehind } from './prepare.ts'
export {
  EMPTY_NARROWABLE,
  exploreNarrowingSchema,
  exploreRowsRequestSchema,
  exploreValueSchema,
  type CompiledNarrowings,
  type ExploreNarrowing,
  type ExplorePoint,
  type ExploreRowsLeg,
  type ExploreRowsMeta,
  type ExploreRowsRequest,
  type FirstPointProbe,
  type NarrowablePart,
  type NarrowablePointParts,
  type NarrowingValue,
  type PreparedRowsBehind,
  type RowsTargetCheck,
} from './schemas.ts'
