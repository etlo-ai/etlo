import { FixWithAgentButton } from '~/components/fix-with-agent-button'
import { Status } from '~/components/status'
import { checkHealthBadgeInfo, type ModelProblem } from '~/features/data/tables/model-checks-model'
import { useFixModelWithAgent } from '~/hooks/use-fix-with-agent'
import { canEdit, useMe } from '~/lib/auth'
import type { ModelCheckHealth } from '~/lib/engine'

const STATUS_TONE = { ok: 'ok', warning: 'warning', failed: 'error' } as const

export function ModelCheckHealthBadge({
  status,
  heldLive = false,
}: {
  status: ModelCheckHealth
  heldLive?: boolean
}) {
  const info = checkHealthBadgeInfo(status)
  if (!info) return null
  const held = heldLive && status === 'blocked'
  return (
    <Status
      tone={STATUS_TONE[info.tone]}
      label={info.label}
      title={held ? 'Latest build blocked; serving the last passing build' : undefined}
    />
  )
}

export function ModelProblemBadge({ problem }: { problem: ModelProblem }) {
  return <Status tone={STATUS_TONE[problem.tone]} label={problem.label} />
}

export function FixModelWithAgentButton({ model }: { model: string }) {
  const me = useMe()
  const fix = useFixModelWithAgent()
  if (!me.data || !canEdit(me.data.role)) return null
  return <FixWithAgentButton pending={fix.isPending} onFix={() => fix.mutate(model)} />
}
