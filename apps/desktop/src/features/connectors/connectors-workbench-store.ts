import type { ConnectorSummary, StreamColumnDetail } from '~/lib/engine'
import { formatColumnType } from '~/lib/format'
import { createStore } from '~/lib/store'

export type ConnectorInspectorTab = 'streams' | 'test' | 'spec'

interface ConnectorsWorkbenchState {
  selectedId: string | null
  tab: ConnectorInspectorTab
  search: string
}

const INITIAL: ConnectorsWorkbenchState = {
  selectedId: null,
  tab: 'streams',
  search: '',
}

export function createConnectorsWorkbenchStore() {
  return createStore(INITIAL, (read, publish) => ({
    select: (id: string) => {
      const current = read()
      if (current.selectedId !== id) publish({ ...current, selectedId: id, tab: 'streams' })
    },
    setTab: (tab: ConnectorInspectorTab) => {
      const current = read()
      if (current.tab !== tab) publish({ ...current, tab })
    },
    setSearch: (search: string) => {
      const current = read()
      if (current.search !== search) publish({ ...current, search })
    },
  }))
}

export function createStreamChildrenStore() {
  return createStore(new Set<string>(), (read, publish) => ({
    toggle: (streamName: string) => {
      const next = new Set(read())
      if (next.has(streamName)) next.delete(streamName)
      else next.add(streamName)
      publish(next)
    },
  }))
}

interface StreamTableDialogState {
  selectedTable: string | null
  filter: string
}

const INITIAL_DIALOG: StreamTableDialogState = {
  selectedTable: null,
  filter: '',
}

export function createStreamTableDialogStore() {
  return createStore(INITIAL_DIALOG, (read, publish) => ({
    open: (tableName: string) => {
      publish({ selectedTable: tableName, filter: '' })
    },
    close: () => {
      if (read().selectedTable !== null) publish(INITIAL_DIALOG)
    },
    setFilter: (filter: string) => {
      const current = read()
      if (current.filter !== filter) publish({ ...current, filter })
    },
  }))
}

export function filterStreamColumns(
  columns: readonly StreamColumnDetail[],
  filter: string,
): readonly StreamColumnDetail[] {
  const query = filter.trim().toLowerCase()
  if (query === '') return columns
  return columns.filter(
    (col) =>
      col.name.toLowerCase().includes(query) ||
      formatColumnType(col.type).includes(query) ||
      (col.role !== null && col.role.includes(query)) ||
      (col.description !== null && col.description.toLowerCase().includes(query)),
  )
}

export interface HostDisplay {
  kind: 'none' | 'configured' | 'fixed'
  text: string
  mono: boolean
}

export function formatConnectorHosts(hosts: readonly string[]): HostDisplay {
  if (hosts.length === 0) {
    return { kind: 'none', text: 'No network access', mono: false }
  }
  const fixed = hosts.filter((host) => !host.includes('{{'))
  const hasTemplate = fixed.length < hosts.length
  if (hasTemplate && fixed.length === 0) {
    return { kind: 'configured', text: 'Configured per source', mono: false }
  }
  if (hasTemplate) {
    return { kind: 'configured', text: `${fixed.join(', ')} + configured hosts`, mono: true }
  }
  return { kind: 'fixed', text: fixed.join(', '), mono: true }
}

export function fixConnectorSpecPrompt(connector: ConnectorSummary): string {
  const errors = connector.errors.map((error) => `- ${error}`).join('\n')
  return `Fix the spec errors in connectors/${connector.id}/connector.json:\n${errors}`
}
