import type { AgentUIMessage, HistoryEntry, KeptValueChanges } from '~/lib/engine'
import { checkChangeRows } from '~/features/value-changes/check-changes-badge'
import { valueChangesLine } from '~/features/value-changes/value-changes-text'
import { plural } from '~/lib/format'

type Part = AgentUIMessage['parts'][number]
type ToolPart = Extract<Part, { type: `tool-${string}` }>
type ChangedFile = HistoryEntry['files'][number]

type TurnUndoTarget = { id: string } | { turnId: string }

export interface TurnUndoAction {
  kind: 'undo' | 'redo'
  target: TurnUndoTarget
}

export interface TouchedArtifact {
  key: string
  kind: ChangedFile['kind']
  label: string
  change: ChangedFile['change']
  openDashboardId: string | null
}

export interface TurnChangesView {
  headline: string
  undone: boolean
  action: TurnUndoAction | null
  artifacts: TouchedArtifact[]
  hasValueDetails: boolean
}

const CHANGE_PRIORITY: Record<ChangedFile['change'], number> = {
  added: 3,
  deleted: 2,
  modified: 1,
}

const ARTIFACT_KINDS = ['dashboard', 'model', 'source', 'connector'] as const

function savedSuccessfully(output: unknown): boolean {
  return typeof output === 'object' && output !== null && 'saved' in output && output.saved === true
}

const ALWAYS_MUTATING_PARTS = new Set<string>([
  'tool-save_model',
  'tool-save_models',
  'tool-delete_model',
  'tool-delete_dashboard',
  'tool-save_dashboard_folder',
  'tool-move_dashboard_to_folder',
  'tool-delete_dashboard_folder',
  'tool-add_source',
  'tool-set_source_streams',
  'tool-delete_source',
  'tool-delete_connector',
])

function isToolPart(part: Part): part is ToolPart {
  return part.type.startsWith('tool-')
}

function partMutatedProject(part: Part): boolean {
  if (!isToolPart(part) || part.state !== 'output-available' || part.preliminary) return false
  if (ALWAYS_MUTATING_PARTS.has(part.type)) return true
  if (part.type === 'tool-save_dashboard' || part.type === 'tool-patch_dashboard') return part.output.saved
  if (part.type === 'tool-save_connector' || part.type === 'tool-save_stream') {
    return savedSuccessfully(part.output)
  }
  if (part.type === 'tool-remove_stream') return !('saved' in part.output)
  return false
}

export function changedProject(message: AgentUIMessage): boolean {
  return message.parts.some(partMutatedProject)
}

function artifactLabel(file: ChangedFile): string {
  if (file.name === null) return 'Project settings'
  if (file.kind === 'model') return `models.${file.name}`
  return file.name
}

export function touchedArtifacts(files: readonly ChangedFile[]): TouchedArtifact[] {
  const byKey = new Map<string, TouchedArtifact>()
  for (const file of files) {
    const key = `${file.kind}:${file.name ?? ''}`
    const existing = byKey.get(key)
    if (existing && CHANGE_PRIORITY[existing.change] >= CHANGE_PRIORITY[file.change]) continue
    byKey.set(key, {
      key,
      kind: file.kind,
      label: artifactLabel(file),
      change: file.change,
      openDashboardId: file.kind === 'dashboard' && file.change !== 'deleted' ? file.name : null,
    })
  }
  return [...byKey.values()]
}

export function hasValueChangeDetails(changes: KeptValueChanges | undefined): boolean {
  if (!changes) return false
  if (changes.failingModels.length > 0) return true
  if (changes.changed.length > 0 || changes.notListed > 0) return true
  if (changes.added > 0 || changes.removed > 0) return true
  if (changes.othersMoved.widgets > 0) return true
  return changes.checkChanges !== undefined && checkChangeRows(changes.checkChanges).length > 0
}

function artifactsHeadline(artifacts: readonly TouchedArtifact[]): string {
  if (artifacts.length === 0) return 'Project updated'
  const counts = ARTIFACT_KINDS.map((kind) => ({
    kind,
    count: artifacts.filter((artifact) => artifact.kind === kind).length,
  })).filter(({ count }) => count > 0)
  if (counts.length === 0) return 'Project settings updated'
  const allDeleted = artifacts.every((artifact) => artifact.change === 'deleted')
  const allAdded = artifacts.every((artifact) => artifact.change === 'added')
  const summary = counts.map(({ kind, count }) => plural(count, kind)).join(' · ')
  if (allDeleted) return `Deleted ${summary}`
  if (allAdded) return `Created ${summary}`
  return `Updated ${summary}`
}

function walkUndoChain(
  origin: HistoryEntry,
  byId: ReadonlyMap<string, HistoryEntry>,
): { latest: HistoryEntry | null; undone: boolean } {
  const visited = new Set<string>([origin.id])
  let current = origin
  let undone = false
  while (current.undoneBy && !visited.has(current.undoneBy)) {
    const next = byId.get(current.undoneBy)
    undone = !undone
    if (!next) return { latest: null, undone }
    visited.add(next.id)
    current = next
  }
  return { latest: current, undone }
}

export function activeTurnHistoryEntries(
  history: readonly HistoryEntry[],
  turnIds: readonly string[],
): HistoryEntry[] {
  if (turnIds.length === 0 || history.length === 0) return []
  const turnSet = new Set(turnIds)
  const byId = new Map(history.map((entry) => [entry.id, entry]))
  return history.filter(
    (entry) => entry.turnId !== null && turnSet.has(entry.turnId) && !walkUndoChain(entry, byId).undone,
  )
}

function resolveUndoChain(
  turnId: string,
  history: readonly HistoryEntry[] | undefined,
  fallbackUndoable: boolean,
): { origin: HistoryEntry | null; undone: boolean; action: TurnUndoAction | null } {
  const origin = history?.find((entry) => entry.turnId === turnId) ?? null
  if (!origin) {
    return {
      origin: null,
      undone: false,
      action: fallbackUndoable ? { kind: 'undo', target: { turnId } } : null,
    }
  }
  const byId = new Map((history ?? []).map((entry) => [entry.id, entry]))
  const { latest, undone } = walkUndoChain(origin, byId)
  return {
    origin,
    undone,
    action: latest ? { kind: undone ? 'redo' : 'undo', target: { id: latest.id } } : null,
  }
}

function noExistingChanged(changes: KeptValueChanges): boolean {
  if (changes.changed.length > 0 || changes.notListed > 0) return false
  if (changes.failingModels.length > 0 || changes.stillFailing > 0) return false
  return changes.checkChanges === undefined || checkChangeRows(changes.checkChanges).length === 0
}

function headlineFor(
  valueChanges: KeptValueChanges | undefined,
  artifacts: readonly TouchedArtifact[],
): string {
  if (!valueChanges) return artifactsHeadline(artifacts)
  const addedOrRemovedOnly =
    noExistingChanged(valueChanges) && (valueChanges.added > 0 || valueChanges.removed > 0)
  if (addedOrRemovedOnly && artifacts.length > 0) return artifactsHeadline(artifacts)
  return valueChangesLine(valueChanges)
}

export function turnChangesView(
  message: AgentUIMessage,
  history: readonly HistoryEntry[] | undefined,
  valueChanges: KeptValueChanges | undefined,
): TurnChangesView | null {
  const turnId = message.metadata?.turnId
  if (!turnId) return null
  const fallbackUndoable = changedProject(message)
  const { origin, undone, action } = resolveUndoChain(turnId, history, fallbackUndoable)
  if (!origin && !fallbackUndoable && !valueChanges) return null
  const artifacts = origin ? touchedArtifacts(origin.files) : []
  return {
    headline: headlineFor(valueChanges, artifacts),
    undone,
    action,
    artifacts,
    hasValueDetails: hasValueChangeDetails(valueChanges),
  }
}
