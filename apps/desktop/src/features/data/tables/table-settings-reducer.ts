import type { SnapshotDays } from '@etlo/connector-sdk/snapshot-days'
import type { ConfigField } from '~/features/connectors/setup-progress'
import type { Exec } from '~/lib/effect-store'
import type { FormConnector } from '~/lib/engine'
import {
  cursorPicked,
  perTableChanged,
  pickedCursors,
  pickedSnapshotDays,
  savedCursors,
  savedSnapshotDays,
  savedTables,
  snapshotDaysAfterCursor,
  snapshotDaysPicked,
  tablesChanged,
  type Cursors,
  type SnapshotDaysByTable,
} from './table-picker'

export interface TablePicks {
  tables: readonly string[]
  cursors: Cursors
  snapshotDays: SnapshotDaysByTable
}

type Picks = { status: 'as-saved' } | { status: 'edited'; picks: TablePicks }

export interface TableSettingsState {
  picks: Picks
  confirmedHosts: string[]
  revision: number
}

export type TableSettingsEvent =
  | { type: 'tables-picked'; saved: TablePicks; tables: readonly string[] }
  | { type: 'cursor-picked'; saved: TablePicks; table: string; cursor: string | null }
  | { type: 'snapshot-days-picked'; saved: TablePicks; table: string; days: SnapshotDays }
  | { type: 'hosts-confirmed'; hosts: string[] }
  | { type: 'tables-saved'; revision: number; source: string }

export type TableSettingsEffect = { type: 'show-toast'; title: string }

export interface TablesSaveCall {
  revision: number
  config: Record<string, unknown>
  confirmedHosts: string[]
}

export const initialTableSettings: TableSettingsState = {
  picks: { status: 'as-saved' },
  confirmedHosts: [],
  revision: 0,
}

const picksHeld = (state: Pick<TableSettingsState, 'picks'>, saved: TablePicks) =>
  state.picks.status === 'edited' ? state.picks.picks : saved

function edited(state: TableSettingsState, picks: TablePicks): TableSettingsState {
  return { ...state, picks: { status: 'edited', picks }, revision: state.revision + 1 }
}

export function tableSettingsReducer(
  state: TableSettingsState,
  event: TableSettingsEvent,
  exec: Exec<TableSettingsEffect>,
): TableSettingsState {
  switch (event.type) {
    case 'tables-picked':
      return edited(state, { ...picksHeld(state, event.saved), tables: event.tables })
    case 'cursor-picked': {
      const held = picksHeld(state, event.saved)
      return edited(state, {
        ...held,
        cursors: cursorPicked(held.cursors, event.table, event.cursor),
        snapshotDays: snapshotDaysAfterCursor(held.snapshotDays, event.table, event.cursor),
      })
    }
    case 'snapshot-days-picked': {
      const held = picksHeld(state, event.saved)
      const snapshotDays = snapshotDaysPicked(held.snapshotDays, event.table, event.days)
      return edited(state, { ...held, snapshotDays })
    }
    case 'hosts-confirmed':
      return { ...state, confirmedHosts: [...new Set([...state.confirmedHosts, ...event.hosts])] }
    case 'tables-saved':
      exec({
        type: 'show-toast',
        title: `Saved the tables of ${event.source}. They apply from the next sync.`,
      })
      return event.revision === state.revision ? { ...state, picks: { status: 'as-saved' } } : state
  }
}

const fieldOfType = (connector: FormConnector, type: ConfigField['type']) =>
  connector.configFields.find((field) => field.type === type)

export function savedPicks(
  connector: FormConnector,
  field: ConfigField,
  config: Record<string, unknown>,
): TablePicks {
  const cursorsField = fieldOfType(connector, 'cursors')
  const snapshotDaysField = fieldOfType(connector, 'snapshot-days')
  return {
    tables: savedTables(config[field.key]),
    cursors: savedCursors(cursorsField && config[cursorsField.key]),
    snapshotDays: savedSnapshotDays(snapshotDaysField && config[snapshotDaysField.key]),
  }
}

export const picksOf = (state: TableSettingsState) => state.picks

export const confirmedHostsOf = (state: TableSettingsState) => state.confirmedHosts

export const revisionOf = (state: TableSettingsState) => state.revision

export function picksShown(state: Pick<TableSettingsState, 'picks'>, saved: TablePicks): TablePicks {
  const held = picksHeld(state, saved)
  const cursors = pickedCursors(held.cursors, held.tables)
  const snapshotDays = pickedSnapshotDays(held.snapshotDays, held.tables)
  return { tables: held.tables, cursors, snapshotDays }
}

export const picksChanged = (saved: TablePicks, shown: TablePicks) =>
  tablesChanged(saved.tables, shown.tables) ||
  perTableChanged(saved.cursors, shown.cursors) ||
  perTableChanged(saved.snapshotDays, shown.snapshotDays)

export const picksSavable = (saved: TablePicks, shown: TablePicks) =>
  picksChanged(saved, shown) && shown.tables.length > 0

export function tableChanges(
  connector: FormConnector,
  field: ConfigField,
  shown: TablePicks,
): Record<string, unknown> {
  const cursorsField = fieldOfType(connector, 'cursors')
  const snapshotDaysField = fieldOfType(connector, 'snapshot-days')
  return {
    [field.key]: shown.tables,
    ...(cursorsField ? { [cursorsField.key]: shown.cursors } : {}),
    ...(snapshotDaysField ? { [snapshotDaysField.key]: shown.snapshotDays } : {}),
  }
}

export function tablesSaveCall(
  state: Pick<TableSettingsState, 'revision' | 'confirmedHosts'>,
  connector: FormConnector,
  field: ConfigField,
  shown: TablePicks,
): TablesSaveCall {
  return {
    revision: state.revision,
    config: tableChanges(connector, field, shown),
    confirmedHosts: state.confirmedHosts,
  }
}

interface SaveRead {
  error: Error | null
  variables?: Pick<TablesSaveCall, 'revision'>
}

export const saveErrorShown = (state: Pick<TableSettingsState, 'revision'>, save: SaveRead) =>
  save.error && save.variables?.revision === state.revision ? save.error.message : null
