import { ZoomInIcon } from 'lucide-react'
import { CopyIcon, ExploreIcon, SqlIcon } from '~/components/icons'
import { AgentIcon } from '~/components/agent-icon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '~/components/ui/dropdown-menu'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { ItemText, RowsBehindItems } from '~/features/dashboard/drill/rows-behind-items'
import type { GrainDrill } from '~/features/dashboard/filters/grain-drill'
import type { OnlyValue, PointOffer } from '~/features/explore/point-actions'
import type { ExplorePoint } from '~/lib/engine'

interface PointMenuProps {
  open: boolean
  pick: ChartPick
  title: string
  offer: PointOffer
  onRowsBehind: (point: ExplorePoint) => void
  onDrill: (values: GrainDrill['values']) => void
  onOnly: (only: OnlyValue) => void
  onAskWhy: (() => void) | undefined
  onCopyValue: (() => void) | undefined
  onCopyData: () => void
  onViewSql: () => void
  onClose: () => void
  onClosed: () => void
}

export function PointMenu({
  open,
  pick,
  title,
  offer,
  onRowsBehind,
  onDrill,
  onOnly,
  onAskWhy,
  onCopyValue,
  onCopyData,
  onViewSql,
  onClose,
  onClosed,
}: PointMenuProps) {
  const anchor = { getBoundingClientRect: () => DOMRect.fromRect(pick.anchor) }
  const { drill } = offer
  return (
    // UI SDK: a modal menu, the default, disables pointer interactions outside it.
    <DropdownMenu
      open={open}
      modal={false}
      onOpenChange={(next) => !next && onClose()}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed()
      }}
    >
      <DropdownMenuContent anchor={anchor} align="start" side="bottom" className="w-auto max-w-96 min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="truncate">{title}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {offer.note && (
            <p className="text-muted-foreground max-w-64 px-2 py-1 text-xs/relaxed">{offer.note}</p>
          )}
          <RowsBehindItems choices={offer.rowsBehind} onRowsBehind={onRowsBehind} />
          {drill && (
            <DropdownMenuItem label={drill.label} onClick={() => onDrill(drill.values)}>
              <ZoomInIcon />
              <ItemText label={drill.label} />
            </DropdownMenuItem>
          )}
          {offer.only.map((only) => (
            <DropdownMenuItem key={only.label} label={only.label} onClick={() => onOnly(only)}>
              <ExploreIcon />
              <ItemText label={only.label} />
            </DropdownMenuItem>
          ))}
          {onAskWhy && (
            <DropdownMenuItem label="Ask why" onClick={onAskWhy}>
              <AgentIcon />
              <ItemText label="Ask why" />
            </DropdownMenuItem>
          )}
          {onCopyValue && (
            <DropdownMenuItem label="Copy value" onClick={onCopyValue}>
              <CopyIcon />
              <ItemText label="Copy value" />
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem label="Copy data" onClick={onCopyData}>
            <CopyIcon />
            <ItemText label="Copy data" />
          </DropdownMenuItem>
          <DropdownMenuItem label="View SQL" onClick={onViewSql}>
            <SqlIcon />
            <ItemText label="View SQL" />
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
