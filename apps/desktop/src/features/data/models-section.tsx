import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react'
import { ModelIcon } from '~/components/icons'
import { Section } from '~/components/section'
import { Status } from '~/components/status'
import { Button } from '~/components/ui/button'
import { Panel, PanelFooter } from '~/components/ui/panel'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { FixModelWithAgentButton, ModelProblemBadge } from '~/features/data/tables/model-check-badge'
import { modelProblem, type ModelProblem } from '~/features/data/tables/model-checks-model'
import { QualifiedName, RowMeta, TableListRow } from '~/features/data/tables/table-row'
import { canEdit, useMe } from '~/lib/auth'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { ModelChecksDetail, Overview } from '~/lib/engine'
import { timeAgo } from '~/lib/format'
import { createStore } from '~/lib/store'

type ModelOverview = Overview['models'][number]

const COLLAPSED_MODEL_LIMIT = 8

function createModelsExpandStore() {
  return createStore(false, (read, publish) => ({
    toggle: () => publish(!read()),
  }))
}

export function modelHasProblem(
  model: ModelOverview,
  checks: readonly ModelChecksDetail[] | undefined,
): ModelProblem | null {
  return modelProblem(
    model,
    checks?.find((detail) => detail.model === model.name),
  )
}

function severityRank(problem: ModelProblem | null): number {
  if (!problem) return 2
  return problem.tone === 'failed' ? 0 : 1
}

function sortModelsByHealth(
  models: readonly ModelOverview[],
  checks: readonly ModelChecksDetail[] | undefined,
): { model: ModelOverview; problem: ModelProblem | null }[] {
  return models
    .map((model, index) => ({ model, problem: modelHasProblem(model, checks), index }))
    .sort((a, b) => severityRank(a.problem) - severityRank(b.problem) || a.index - b.index)
    .map(({ model, problem }) => ({ model, problem }))
}

function UpstreamCount({ dependencies }: { dependencies: readonly string[] }) {
  if (dependencies.length === 0) return <span className="hidden w-24 shrink-0 md:block" />
  return (
    <span className="hidden w-24 shrink-0 justify-end md:flex">
      <Tooltip>
        <TooltipTrigger render={<span className="flex" />}>
          <RowMeta>{dependencies.length} upstream</RowMeta>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-xs">
          <div className="flex flex-col gap-0.5 text-2xs">
            {dependencies.map((dependency) => (
              <span key={dependency}>{dependency}</span>
            ))}
          </div>
        </TooltipContent>
      </Tooltip>
    </span>
  )
}

function ProblemSummary({ problem }: { problem: ModelProblem }) {
  const summary = <span className="text-muted-foreground truncate text-xs">{problem.summary}</span>
  if (problem.detail === null) return summary
  return (
    <Tooltip>
      <TooltipTrigger render={summary} />
      <TooltipContent className="max-w-sm break-words">{problem.detail}</TooltipContent>
    </Tooltip>
  )
}

function ModelStatusCell({ model, problem }: { model: ModelOverview; problem: ModelProblem | null }) {
  return (
    <span className="flex w-24 shrink-0 justify-end">
      {problem && <ModelProblemBadge problem={problem} />}
      {!problem && model.checkStatus === 'passing' && <Status tone="ok" label="Passing" />}
    </span>
  )
}

function builtLine(model: ModelOverview, problem: ModelProblem | null, fixable: boolean): string | null {
  if (fixable || problem?.tone === 'failed' || !model.builtAt) return null
  return `built ${timeAgo(model.builtAt, undefined, 'narrow')}`
}

export function ModelsSection({
  models,
  checks,
  filtering = false,
  onOpenTable,
}: {
  models: Overview['models']
  checks: readonly ModelChecksDetail[] | undefined
  filtering?: boolean
  onOpenTable: (table: string) => void
}) {
  const expandStore = useLocalStore(createModelsExpandStore)
  const expanded = useStore(expandStore)
  const me = useMe()
  const editable = me.data ? canEdit(me.data.role) : false

  if (models.length === 0) return null

  const sorted = sortModelsByHealth(models, checks)
  const canCollapse = !filtering && sorted.length > COLLAPSED_MODEL_LIMIT
  const visible = canCollapse && !expanded ? sorted.slice(0, COLLAPSED_MODEL_LIMIT) : sorted

  return (
    <Section
      title="Models"
      count={models.length}
      description={
        <>
          SQL in <code className="font-mono">models/</code>, rebuilt when upstream tables change
        </>
      }
    >
      <Panel>
        <div className="divide-divider flex flex-col divide-y">
          {visible.map(({ model, problem }) => {
            const fixable = problem !== null && editable
            return (
              <TableListRow
                key={model.name}
                table={`models.${model.name}`}
                onOpen={onOpenTable}
                trailing={fixable && <FixModelWithAgentButton model={model.name} />}
              >
                <ModelIcon className="text-muted-foreground size-3.5 shrink-0" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <QualifiedName name={`models.${model.name}`} />
                  {problem && <ProblemSummary problem={problem} />}
                </span>
                <UpstreamCount dependencies={model.dependencies} />
                <ModelStatusCell model={model} problem={problem} />
                <RowMeta className="w-32">{builtLine(model, problem, fixable)}</RowMeta>
              </TableListRow>
            )
          })}
        </div>
        {canCollapse && (
          <PanelFooter className="justify-center">
            <Button variant="plain" size="xs" onClick={expandStore.toggle}>
              {expanded ? (
                <>
                  Show fewer models
                  <ChevronUpIcon data-icon="inline-end" />
                </>
              ) : (
                <>
                  Show all {sorted.length} models
                  <ChevronDownIcon data-icon="inline-end" />
                </>
              )}
            </Button>
          </PanelFooter>
        )}
      </Panel>
    </Section>
  )
}
