import { ChevronRightIcon, PipetteIcon, RotateCcwIcon } from 'lucide-react'
import { ColorField } from '~/components/color-field'
import { GroupLabel } from '~/components/group-label'
import { SearchField } from '~/components/search-field'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { FOCUS_RING } from '~/components/ui/focus'
import { cn } from '~/lib/cn'
import { markUses } from './find-color-page'
import { FindColor } from './find-color-picker'
import { dispatchThemeEditor } from './theme-editor'
import { whyAdjusted, type ColorGroupView, type ColorRow, type ThemeEditorView } from './theme-editor-view'

function Chip({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      className="ring-border size-2.5 rounded-xs ring-1 ring-inset"
      style={{ background: color }}
    />
  )
}

function ColorRoleRow({ row }: { row: ColorRow }) {
  const { role, adjusted } = row
  return (
    <li
      data-color-role={role}
      data-found={row.found || undefined}
      className="data-found:bg-muted -mx-2 flex flex-col gap-1 rounded-md px-2 py-1"
    >
      <div className="flex min-h-7 items-center gap-2">
        <ColorField
          layout="swatch"
          aria-label={role}
          value={row.value}
          drawn={row.drawn}
          translucent={row.translucent}
          onChange={(color) => dispatchThemeEditor({ type: 'color-set', role, color })}
        />
        <Button
          variant="text"
          size="inline"
          tooltip={`${role}: mark where it is drawn`}
          className="min-w-0 flex-1 justify-start font-mono"
          onClick={() => markUses(role)}
        >
          <span className="truncate font-normal">{role}</span>
        </Button>
        {row.handSet && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Reset ${role} to the seeds`}
            tooltip="Set by hand: reset to what the seeds give"
            onClick={() => dispatchThemeEditor({ type: 'color-reset', role })}
          >
            <RotateCcwIcon />
          </Button>
        )}
      </div>
      {adjusted && (
        <div className="flex gap-2">
          <span aria-hidden className="w-7.5 shrink-0" />
          <div className="flex flex-col items-start gap-1">
            <Badge variant="outline">
              <Chip color={adjusted.picked} />
              <span aria-hidden>→</span>
              <Chip color={adjusted.drawn} />
              Adjusted
            </Badge>
            <p className="text-muted-foreground text-xs">
              Picked <span className="font-mono">{adjusted.picked}</span>, drawn{' '}
              <span className="font-mono">{adjusted.drawn}</span>. {whyAdjusted(adjusted)}
            </p>
          </div>
        </div>
      )}
    </li>
  )
}

function ColorGroup({ group }: { group: ColorGroupView }) {
  return (
    <div role="group" aria-label={group.title} data-color-group={group.id} className="flex flex-col gap-1">
      <GroupLabel as="h3">{group.title}</GroupLabel>
      <ul className="flex flex-col text-xs">
        {group.rows.map((row) => (
          <ColorRoleRow key={row.role} row={row} />
        ))}
      </ul>
    </div>
  )
}

export function AllColorsPart({ view }: { view: ThemeEditorView }) {
  const { open, filter, groups } = view.allColors
  const { picking } = view.find
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => dispatchThemeEditor({ type: next ? 'all-colors-opened' : 'all-colors-closed' })}
      render={<section aria-label="All colors" className="flex flex-col" data-slot="all-colors" />}
    >
      <div className="bg-popover sticky top-0 z-(--z-sticky) flex flex-col gap-4 px-6 py-6">
        <div className="flex h-6 items-center justify-between gap-2">
          <CollapsibleTrigger
            className={cn(
              FOCUS_RING,
              'group font-heading flex items-center gap-1.5 rounded-sm text-sm font-medium',
            )}
          >
            <ChevronRightIcon className="text-faint-foreground size-3.5 transition-transform group-data-open:rotate-90" />
            All colors
          </CollapsibleTrigger>
          <Button
            variant={picking ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={picking}
            tooltip="Click anything in the app to name the color roles that draw it"
            className="-mr-2"
            onClick={() => dispatchThemeEditor({ type: picking ? 'find-stopped' : 'find-started' })}
          >
            <PipetteIcon data-icon="inline-start" />
            Find a color
          </Button>
        </div>
        <FindColor view={view} />
      </div>
      <CollapsibleContent className="flex flex-col gap-4 px-6 pb-6">
        <SearchField
          aria-label="Filter colors by name"
          placeholder="Search colors…"
          className="w-full"
          value={filter}
          onValueChange={(query) => dispatchThemeEditor({ type: 'colors-filtered', query })}
        />
        {groups.map((group) => (
          <ColorGroup key={group.id} group={group} />
        ))}
        {groups.length === 0 && (
          <p className="text-muted-foreground text-xs">No color role has “{filter.trim()}” in its name.</p>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
