import { RowsIcon } from '~/components/icons'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'

export function WidgetEmpty() {
  return (
    <Empty size="sm" className="h-full">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <RowsIcon />
        </EmptyMedia>
        <EmptyTitle>No rows</EmptyTitle>
      </EmptyHeader>
    </Empty>
  )
}
