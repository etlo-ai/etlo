import { WarningIcon } from '~/components/icons'
import { Fragment } from 'react'

import type { DrillTarget } from '~/features/dashboard/drill/drill-actions'
import type { DashboardBlockedModel } from '~/lib/engine'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'

export function BlockedModelsNotice({
  models,
  onNavigate,
}: {
  models: readonly DashboardBlockedModel[]
  onNavigate: (target: DrillTarget) => void
}) {
  if (models.length === 0) return null
  const anyHeldLive = models.some((model) => model.heldLive)
  const prefix = anyHeldLive
    ? 'Showing last passing build — latest checks failed on'
    : 'Latest checks failed on'
  return (
    <Alert variant="muted" className="w-fit max-w-full">
      <WarningIcon className="text-warning-foreground" />
      <AlertDescription className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span>{prefix}</span>
        {models.map((model, index) => (
          <Fragment key={model.name}>
            {index > 0 && <span>,</span>}
            <Button
              variant="link"
              size="inline"
              className="font-mono"
              onClick={() => onNavigate({ kind: 'table', table: model.table })}
            >
              {model.table}
            </Button>
          </Fragment>
        ))}
      </AlertDescription>
    </Alert>
  )
}
