import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { Toggle } from '~/components/ui/toggle'
import { formatValue } from '~/lib/format'

const PAGE_SIZES = [25, 50, 100, 200]

export type Page = { pageIndex: number; pageSize: number }

type PageSlot = number | 'gap'

const GAP: PageSlot[] = ['gap']

function pageWindow(page: number, count: number, size = 5): PageSlot[] {
  if (count <= size + 2) return Array.from({ length: count }, (_, i) => i)
  const start = Math.max(1, Math.min(page - Math.floor(size / 2), count - 1 - size))
  const middle = Array.from({ length: size }, (_, i) => start + i)
  return [0, ...(start > 1 ? GAP : []), ...middle, ...(start + size < count - 1 ? GAP : []), count - 1]
}

export function DataGridPagination({
  pageIndex,
  pageSize,
  total,
  onChange,
}: {
  pageIndex: number
  pageSize: number
  total: number
  onChange: (page: Page) => void
}) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const from = total === 0 ? 0 : pageIndex * pageSize + 1
  const to = Math.min((pageIndex + 1) * pageSize, total)
  const go = (index: number) => onChange({ pageIndex: index, pageSize })

  return (
    <div data-slot="data-grid-pagination" className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <span className="text-muted-foreground text-xs">Rows per page</span>
        <Select
          value={String(pageSize)}
          onValueChange={(value) => onChange({ pageIndex: 0, pageSize: Number(value) })}
        >
          <SelectTrigger size="sm" className="w-fit min-w-16" aria-label="Rows per page">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false} className="min-w-(--anchor-width)">
            {PAGE_SIZES.map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center gap-3">
        <span className="text-muted-foreground text-xs text-nowrap tabular-nums">
          {formatValue(from)} – {formatValue(to)} of {formatValue(total)}
        </span>
        {pageCount > 1 && (
          <div className="flex items-center gap-1">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Previous page"
              tooltip="Previous page"
              disabled={pageIndex === 0}
              onClick={() => go(pageIndex - 1)}
            >
              <ChevronLeftIcon />
            </Button>
            {pageWindow(pageIndex, pageCount).map((index, i) =>
              index === 'gap' ? (
                <span key={`gap-${i}`} className="text-muted-foreground px-1 text-xs">
                  …
                </span>
              ) : (
                <Toggle
                  key={index}
                  size="sm"
                  pressed={index === pageIndex}
                  aria-current={index === pageIndex ? 'page' : undefined}
                  className="tabular-nums"
                  onPressedChange={() => go(index)}
                >
                  {index + 1}
                </Toggle>
              ),
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Next page"
              tooltip="Next page"
              disabled={pageIndex >= pageCount - 1}
              onClick={() => go(pageIndex + 1)}
            >
              <ChevronRightIcon />
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
