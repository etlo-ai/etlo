import type { CommunityConnectorDetail } from '~/lib/engine'
import { formatColumnType } from '~/lib/format'
import { createStore } from '~/lib/store'

export { formatColumnType }

type CommunityStream = CommunityConnectorDetail['streams'][number]
type CommunityColumn = CommunityStream['columnList'][number]

export interface PreviewTable {
  name: string
  syncLabel: string
  columns: readonly CommunityColumn[]
  footer: string | null
  isChild: boolean
}

export function buildPreviewTables(streams: readonly CommunityStream[]): PreviewTable[] {
  const tables: PreviewTable[] = []
  for (const stream of streams) {
    const childNames = stream.childTables.map((child) => child.name)
    const footerParts: string[] = []
    if (stream.parent) footerParts.push(`Parent: ${stream.parent}`)
    if (childNames.length > 0) footerParts.push(`Child tables: ${childNames.join(', ')}`)
    tables.push({
      name: stream.name,
      syncLabel: stream.syncMode,
      columns: stream.columnList,
      footer: footerParts.length > 0 ? footerParts.join(' · ') : null,
      isChild: false,
    })
    for (const child of stream.childTables) {
      const joinHint = child.parentKey.length > 0 ? ` (${child.parentKey.join(', ')})` : ''
      tables.push({
        name: child.name,
        syncLabel: `child of ${stream.name}`,
        columns: child.columns,
        footer: `Child table of ${stream.name}${joinHint}`,
        isChild: true,
      })
    }
  }
  return tables
}

export function resolveActiveTable(
  tables: readonly PreviewTable[],
  selectedName: string | null,
): PreviewTable | undefined {
  if (selectedName === null) return tables[0]
  return tables.find((table) => table.name === selectedName) ?? tables[0]
}

const NO_TABLE: string | null = null

export function createCommunityTablesStore() {
  return createStore(NO_TABLE, (_read, publish) => ({
    select: (name: string) => publish(name),
  }))
}
