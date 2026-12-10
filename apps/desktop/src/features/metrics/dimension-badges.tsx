import { Badge } from '~/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { createDimensionOverflowStore } from '~/features/metrics/dimension-overflow-store'
import { useLocalStore, useStore } from '~/lib/effect-store'

export function DimensionBadges({ dimensions }: { dimensions: readonly string[] }) {
  const store = useLocalStore(() => createDimensionOverflowStore(dimensions.length))
  const visibleCount = useStore(store)
  const clamped = Math.min(visibleCount, dimensions.length)
  const visible = dimensions.slice(0, clamped)
  const overflow = dimensions.slice(clamped)
  const singleTruncated = dimensions.length === 1

  return (
    <div ref={store.observeContainer} className="relative flex w-full min-w-0 items-center">
      <div aria-hidden className="pointer-events-none invisible absolute inset-0 overflow-hidden">
        <div ref={store.observeProbe} className="flex w-max flex-nowrap items-center gap-1">
          {dimensions.map((dimension) => (
            <Badge key={dimension} variant="outline">
              {dimension}
            </Badge>
          ))}
          <Badge variant="outline" className="tabular-nums">
            +{dimensions.length}
          </Badge>
        </div>
      </div>

      <span className="flex min-w-0 flex-nowrap items-center gap-1">
        {singleTruncated
          ? visible.map((dimension) => (
              <Tooltip key={dimension}>
                <TooltipTrigger
                  render={
                    <Badge variant="outline" tabIndex={0} className="max-w-full shrink">
                      <span className="truncate">{dimension}</span>
                    </Badge>
                  }
                />
                <TooltipContent>{dimension}</TooltipContent>
              </Tooltip>
            ))
          : visible.map((dimension) => (
              <Badge key={dimension} variant="outline">
                {dimension}
              </Badge>
            ))}
        {overflow.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Badge variant="outline" tabIndex={0} className="tabular-nums">
                  {visible.length > 0 ? `+${overflow.length}` : `${overflow.length}`}
                </Badge>
              }
            />
            <TooltipContent>{overflow.join(', ')}</TooltipContent>
          </Tooltip>
        )}
      </span>
    </div>
  )
}
