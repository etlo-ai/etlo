import { RowsIcon } from '~/components/icons'
import { DropdownMenuItem } from '~/components/ui/dropdown-menu'
import type { RowsBehindChoice } from '~/features/explore/point-actions'
import type { ExplorePoint } from '~/lib/engine'

interface ItemTextProps {
  label: string
  detail?: string
}

export function ItemText({ label, detail }: ItemTextProps) {
  return (
    <>
      <span className="shrink-0">{label}</span>
      {detail && <span className="min-w-0 truncate text-muted-foreground">{detail}</span>}
    </>
  )
}

interface RowsBehindItemsProps {
  choices: RowsBehindChoice[]
  onRowsBehind: (point: ExplorePoint) => void
}

function choiceTitle(choice: RowsBehindChoice): string {
  const action = choice.actionLabel ?? 'Rows behind'
  if (choice.label === null) return action
  if (choice.actionLabel) return `${action} · ${choice.label}`
  return `Rows behind ${choice.label}`
}

export function RowsBehindItems({ choices, onRowsBehind }: RowsBehindItemsProps) {
  return choices.map((choice) => {
    const action = choice.actionLabel ?? 'Rows behind'
    return (
      <DropdownMenuItem
        key={JSON.stringify(choice.point)}
        label={action}
        title={choiceTitle(choice)}
        onClick={() => onRowsBehind(choice.point)}
      >
        <RowsIcon />
        <ItemText label={action} detail={choice.label ?? undefined} />
      </DropdownMenuItem>
    )
  })
}
