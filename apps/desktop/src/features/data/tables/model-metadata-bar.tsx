import { useQuery } from '@tanstack/react-query'
import { InfoIcon } from '~/components/icons'
import { GroupLabel } from '~/components/group-label'
import { KeyValueRow } from '~/components/key-value-row'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { createToggleStore } from '~/lib/store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ModelDimension, type ModelMetadata } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

function hasAnyMetadata(metadata: ModelMetadata | undefined): metadata is ModelMetadata {
  if (!metadata) return false
  const hasDimensions = metadata.dimensions !== undefined && Object.keys(metadata.dimensions).length > 0
  return (
    Boolean(metadata.description) || Boolean(metadata.timeColumn) || hasDimensions || Boolean(metadata.notes)
  )
}

const slugOf = (label: string) =>
  label
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')

function dimensionKeyText(dimKey: string, dimension: ModelDimension) {
  if (dimension.column && dimension.column !== dimKey) return `${dimKey} → ${dimension.column}`
  return dimension.label !== undefined && dimKey === slugOf(dimension.label) ? null : dimKey
}

function DimensionItem({ dimKey, dimension }: { dimKey: string; dimension: ModelDimension }) {
  const keyText = dimensionKeyText(dimKey, dimension)
  const item = (
    <Badge variant="outline">
      {dimension.label}
      {keyText && <span className="text-muted-foreground font-mono">{keyText}</span>}
    </Badge>
  )
  if (!dimension.description) return item
  return (
    <Tooltip>
      <TooltipTrigger render={item} />
      <TooltipContent className="max-w-xs">{dimension.description}</TooltipContent>
    </Tooltip>
  )
}

function MetadataProperties({
  timeColumn,
  dimensionEntries,
}: {
  timeColumn: string | undefined
  dimensionEntries: readonly [string, ModelDimension][]
}) {
  if (!timeColumn && dimensionEntries.length === 0) return null
  return (
    <div className="flex flex-col gap-2">
      {timeColumn && (
        <KeyValueRow label="Time column">
          <code className="font-mono text-xs">{timeColumn}</code>
        </KeyValueRow>
      )}
      {dimensionEntries.length > 0 && (
        <div className="flex flex-col gap-2">
          <GroupLabel count={dimensionEntries.length}>Dimensions</GroupLabel>
          <div className="flex flex-wrap items-center gap-1.5">
            {dimensionEntries.map(([key, dimension]) => (
              <DimensionItem key={key} dimKey={key} dimension={dimension} />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function MetadataPopoverBody({ metadata }: { metadata: ModelMetadata }) {
  const dimensionEntries = Object.entries(metadata.dimensions ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const hasProperties = Boolean(metadata.timeColumn) || dimensionEntries.length > 0

  return (
    <PopoverContent variant="list" align="start" className="divide-divider w-80 divide-y">
      {metadata.description && (
        <p className="text-foreground p-3 text-xs leading-relaxed text-pretty">{metadata.description}</p>
      )}
      {hasProperties && (
        <div className="p-3">
          <MetadataProperties timeColumn={metadata.timeColumn} dimensionEntries={dimensionEntries} />
        </div>
      )}
      {metadata.notes && (
        <p
          data-slot="model-notes"
          className="text-muted-foreground p-3 text-xs leading-relaxed text-pretty whitespace-pre-line"
        >
          {metadata.notes}
        </p>
      )}
    </PopoverContent>
  )
}

export function ModelMetadataBar({ modelName }: { modelName: string }) {
  const store = useLocalStore(createToggleStore)
  const open = useStore(store)
  const detail = useQuery({
    queryKey: queryKeys.modelChecks.one(modelName),
    queryFn: () => client.models.modelChecks(modelName),
  })
  const metadata = detail.data
  if (!hasAnyMetadata(metadata)) return null

  return (
    <span data-slot="model-metadata-bar" className="inline-flex items-center">
      <Popover open={open} onOpenChange={store.setOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Model details"
              tooltip={metadata.description || 'Model details'}
            >
              <InfoIcon />
            </Button>
          }
        />
        <MetadataPopoverBody metadata={metadata} />
      </Popover>
    </span>
  )
}
