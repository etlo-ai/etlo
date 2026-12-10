import { WarningIcon } from '~/components/icons'
import type { PartialLineageNode } from '~/lib/engine'
import { partialNodeTarget, type LineageTarget } from '~/features/data/tables/lineage-panel-model'
import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'

export function PartialLineageNotice({
  nodes,
  onNavigate,
}: {
  nodes: readonly PartialLineageNode[]
  onNavigate: (target: LineageTarget) => void
}) {
  return (
    <Alert variant="warning">
      <WarningIcon />
      <AlertTitle>Partial lineage — coverage may be incomplete</AlertTitle>
      <AlertDescription className="flex flex-col gap-1.5">
        <span>
          One or more queries along this path could not be fully parsed or use dynamic SQL, so some upstream
          or downstream links may be missing.
        </span>
        {nodes.length > 0 && (
          <ul className="flex flex-col gap-1">
            {nodes.map((node) => {
              const target = partialNodeTarget(node)
              return (
                <li
                  key={`${node.kind}:${node.dashboardId ?? ''}:${node.id}`}
                  className="flex flex-wrap gap-1.5"
                >
                  {target ? (
                    <Button
                      variant="text"
                      size="inline"
                      className="font-mono"
                      onClick={() => onNavigate(target)}
                    >
                      {node.label}
                    </Button>
                  ) : (
                    <span className="text-warning-foreground font-mono font-medium">{node.label}</span>
                  )}
                  <span>— {node.reason}</span>
                </li>
              )
            })}
          </ul>
        )}
      </AlertDescription>
    </Alert>
  )
}
