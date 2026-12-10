export {
  configFieldsOf,
  connectorFromSpec,
  loadConnectorSpec,
  parseConnectorSpec,
  scriptsNamed,
  type SpecFacts,
  type SpecProblem,
  type StreamScripts,
} from './declarative/interpreter.ts'
export { hostShape, resolveHosts } from './declarative/hosts.ts'
export { connectorFormat, connectorReference } from './declarative/reference.ts'
export { coerce } from './declarative/page-records.ts'
export { plannedRequests, type PlannedRequest } from './declarative/planned-requests.ts'
export { startPageOf } from './declarative/signed-in.ts'
export { recordedShape } from './declarative/site-change.ts'
