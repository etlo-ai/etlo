import { useDeferredValue, useRef, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CommunityIcon } from '~/components/icons'
import { AgentIcon } from '~/components/agent-icon'
import { ConnectorIcon } from '~/components/connector-icon'
import { ConnectorLogo, logoCorner, WEBSITE_ICON_SRC } from '~/components/connector-logo'
import { SearchField } from '~/components/search-field'
import { Button } from '~/components/ui/button'
import { FieldError } from '~/components/ui/field'
import { Skeleton } from '~/components/ui/skeleton'
import {
  BUILD_CONNECTOR_REQUEST,
  buildConnectorRequest,
  showsBuildEntry,
  showsWebsiteEntry,
  WEBSITE_REQUEST,
} from '~/features/data/sources/agent-entries'
import { browseConnectors } from '~/features/data/sources/connector-browse'
import { createConnectorPickerStore } from '~/features/data/sources/connector-picker-store'
import { CATEGORY_LABELS } from '~/lib/connector-display'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ConnectorSummary } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { ItemButton } from '~/components/ui/item'

function CategoryButton({
  label,
  count,
  active,
  onClick,
}: {
  label: string
  count: number
  active: boolean
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={active ? 'secondary' : 'ghost'}
      aria-pressed={active}
      onClick={onClick}
    >
      {label}
      <span className="text-muted-foreground tabular-nums">{count}</span>
    </Button>
  )
}

const LOGO_SIZE = 28

const LOADING_ROWS = [0, 1, 2, 3, 4, 5]

const focusOnMount = (field: HTMLInputElement | null) => field?.focus()

function PickerRow({
  icon,
  name,
  note,
  description,
  onPick,
  disabled = false,
}: {
  icon: ReactNode
  name: string
  note?: string | null
  description: string | null
  onPick: () => void
  disabled?: boolean
}) {
  return (
    <ItemButton size="sm" disabled={disabled} className="flex-nowrap" onClick={onPick}>
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5 font-medium">
          <span className="truncate">{name}</span>
          {note && <span className="text-muted-foreground shrink-0 font-normal">{note}</span>}
        </span>
        <span className="text-muted-foreground truncate">{description}</span>
      </span>
    </ItemButton>
  )
}

function ConnectorRow({ connector, onPick }: { connector: ConnectorSummary; onPick: () => void }) {
  return (
    <PickerRow
      icon={<ConnectorIcon connector={connector} size={LOGO_SIZE} />}
      name={connector.name}
      note={connector.category && CATEGORY_LABELS[connector.category]}
      description={connector.description}
      onPick={onPick}
    />
  )
}

function AgentIconFrame({ children }: { children: ReactNode }) {
  return (
    <span
      className="bg-muted text-muted-foreground flex shrink-0 items-center justify-center [&_svg]:size-5"
      style={{ width: LOGO_SIZE, height: LOGO_SIZE, borderRadius: logoCorner(LOGO_SIZE) }}
      aria-hidden
    >
      {children}
    </span>
  )
}

function WebsiteRow({ browserHost, onPick }: { browserHost: boolean; onPick: () => void }) {
  return (
    <PickerRow
      icon={<ConnectorLogo id="website" src={WEBSITE_ICON_SRC} size={LOGO_SIZE} />}
      name="Website"
      note={browserHost ? null : 'Needs the desktop app'}
      description="Data from a site you can open in a browser, signed in or not"
      onPick={onPick}
      disabled={!browserHost}
    />
  )
}

function BuildConnectorRow({ search, onPick }: { search: string; onPick: () => void }) {
  return (
    <PickerRow
      icon={
        <AgentIconFrame>
          <AgentIcon />
        </AgentIconFrame>
      }
      name={search ? `Build a connector for “${search}”` : 'Build a connector'}
      description="The agent builds and tests a connector for any API"
      onPick={onPick}
    />
  )
}

export function ConnectorPicker({
  onPick,
  onBrowseCommunity,
  onStartInNewChat,
}: {
  onPick: (connector: ConnectorSummary) => void
  onBrowseCommunity: () => void
  onStartInNewChat: (request: string) => void
}) {
  const connectors = useQuery({ queryKey: queryKeys.connectors, queryFn: client.connectors.list })
  const overview = useQuery({
    queryKey: queryKeys.overview,
    queryFn: () => client.overview(),
    refetchOnMount: 'always',
  })
  if (connectors.error) return <FieldError>{connectors.error.message}</FieldError>
  if (!connectors.data) {
    return (
      <div className="flex h-80 flex-col gap-2" aria-busy>
        {LOADING_ROWS.map((row) => (
          <Skeleton key={row} className="h-11 w-full" />
        ))}
      </div>
    )
  }
  return (
    <ConnectorBrowser
      connectors={connectors.data}
      onPick={onPick}
      onBrowseCommunity={onBrowseCommunity}
      onStartInNewChat={onStartInNewChat}
      browserHost={overview.data?.browserHost ?? false}
    />
  )
}

function ConnectorBrowser({
  connectors,
  onPick,
  onBrowseCommunity,
  onStartInNewChat,
  browserHost,
}: {
  connectors: ConnectorSummary[]
  onPick: (connector: ConnectorSummary) => void
  onBrowseCommunity: () => void
  onStartInNewChat: (request: string) => void
  browserHost: boolean
}) {
  const pickWebsite = () => onStartInNewChat(WEBSITE_REQUEST)
  const picker = useLocalStore(createConnectorPickerStore)
  const { search, category } = useStore(picker)
  const deferredSearch = useDeferredValue(search)
  const filter = { search: deferredSearch, category }
  const browsed = browseConnectors(connectors, filter)
  const first = browsed.connectors[0]
  const typed = deferredSearch.trim()
  const matched = browsed.connectors.length > 0
  const showsWebsite = showsWebsiteEntry(filter, browsed.connectors.length)
  const showsBuild = showsBuildEntry(filter, browsed.connectors.length)
  const buildConnector = () =>
    onStartInNewChat(typed ? buildConnectorRequest(typed) : BUILD_CONNECTOR_REQUEST)
  const agentRowsFirst = !(typed && matched)
  const agentRows = (
    <>
      {showsBuild && <BuildConnectorRow search={typed} onPick={buildConnector} />}
      {showsWebsite && <WebsiteRow browserHost={browserHost} onPick={pickWebsite} />}
    </>
  )
  const list = useRef<HTMLDivElement>(null)
  const scrollListToTop = () => list.current?.scrollTo({ top: 0 })

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <SearchField
        ref={focusOnMount}
        className="w-full"
        aria-label="Search connectors"
        placeholder="Search connectors…"
        value={search}
        onValueChange={(next) => {
          picker.editSearch(next)
          scrollListToTop()
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          if (first) onPick(first)
          else if (showsBuild) buildConnector()
        }}
      />

      {browsed.categories.length > 0 && (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Categories">
          <CategoryButton
            label="All"
            count={browsed.total}
            active={category === null}
            onClick={() => {
              picker.pickCategory(null)
              scrollListToTop()
            }}
          />
          {browsed.categories.map((tab) => (
            <CategoryButton
              key={tab.category}
              label={tab.label}
              count={tab.count}
              active={category === tab.category}
              onClick={() => {
                picker.pickCategory(tab.category)
                scrollListToTop()
              }}
            />
          ))}
        </div>
      )}

      <div ref={list} className="-mx-2 flex h-80 flex-col gap-0.5 overflow-y-auto px-2">
        {typed && !matched && (
          <p className="text-muted-foreground px-2 pt-1 pb-1.5 text-xs">No connector matches “{typed}”.</p>
        )}
        {agentRowsFirst && agentRows}
        {browsed.connectors.map((connector) => (
          <ConnectorRow key={connector.id} connector={connector} onPick={() => onPick(connector)} />
        ))}
        {!agentRowsFirst && agentRows}
      </div>
      <p className="text-muted-foreground flex items-center gap-1 border-t pt-2 text-xs">
        <CommunityIcon className="size-3.5" />
        Another tool? Ready-made connectors are in the
        <Button type="button" variant="link" size="inline" onClick={onBrowseCommunity}>
          Community
        </Button>
      </p>
    </div>
  )
}
