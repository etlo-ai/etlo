import type { ReactNode } from 'react'
import { PageBody } from '~/components/page-body'
import { Section } from '~/components/section'
import { Button } from '~/components/ui/button'
import { decisionOf, type DecisionNumber } from '~/features/specimen/design-decisions'
import {
  DOCUMENT_LEGEND,
  DocumentFrame,
  WORKBENCH_LEGEND,
  WorkbenchFrame,
} from '~/features/specimen/pages-document-workbench'
import {
  CARD_GRID_LEGEND,
  CardGridFrame,
  LIST_VIEW_LEGEND,
  ListViewFrame,
} from '~/features/specimen/pages-list-grid'
import {
  SETTINGS_LEGEND,
  SettingsFrame,
  STATES_LEGEND,
  StatesFrames,
} from '~/features/specimen/pages-settings-states'
import { Marker, type LegendEntry } from '~/features/specimen/specimen-furniture'
import { cn } from '~/lib/cn'

interface PageKind {
  readonly title: string
  readonly usedBy: string
  readonly legend: readonly LegendEntry[]
  readonly legendPlace: 'beside' | 'under'
  readonly Frame: () => ReactNode
}

const PAGE_KINDS: readonly PageKind[] = [
  {
    title: 'List view',
    usedBy: 'Data, Community, Connectors',
    legend: LIST_VIEW_LEGEND,
    legendPlace: 'beside',
    Frame: ListViewFrame,
  },
  {
    title: 'Card grid',
    usedBy: 'Metrics, dashboards',
    legend: CARD_GRID_LEGEND,
    legendPlace: 'beside',
    Frame: CardGridFrame,
  },
  {
    title: 'Document page',
    usedBy: 'Metric detail, Dashboard, Explore, Community connector',
    legend: DOCUMENT_LEGEND,
    legendPlace: 'beside',
    Frame: DocumentFrame,
  },
  {
    title: 'Workbench: a rail and a detail pane',
    usedBy: 'History, Connectors, Table, SQL',
    legend: WORKBENCH_LEGEND,
    legendPlace: 'beside',
    Frame: WorkbenchFrame,
  },
  {
    title: 'Settings page',
    usedBy: 'Settings: General, Agent, Members, MCP server, Appearance, Engine, About',
    legend: SETTINGS_LEGEND,
    legendPlace: 'beside',
    Frame: SettingsFrame,
  },
  {
    title: 'One view, loading, empty and failed',
    usedBy: 'Every view; this one is Metrics',
    legend: STATES_LEGEND,
    legendPlace: 'under',
    Frame: StatesFrames,
  },
]

interface LegendProps {
  entries: readonly LegendEntry[]
  place: PageKind['legendPlace']
  onOpenDecision: (number: DecisionNumber) => void
}

function Legend({ entries, place, onOpenDecision }: LegendProps) {
  return (
    <ol className={cn('grid min-w-0 gap-x-6 gap-y-3', place === 'under' && 'sm:grid-cols-2 lg:grid-cols-4')}>
      {entries.map((entry, index) => {
        const decision = decisionOf(entry.decision)
        return (
          <li key={entry.what} className="flex min-w-0 items-start gap-2">
            <Marker n={index + 1} />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-pretty">{entry.what}</span>
              <span className="flex min-w-0 text-2xs">
                <Button
                  variant="plain"
                  size="inline"
                  className="max-w-full min-w-0"
                  onClick={() => onOpenDecision(decision.number)}
                >
                  <span className="text-start text-pretty whitespace-normal">
                    {decision.number} · {decision.name}
                  </span>
                </Button>
              </span>
            </div>
          </li>
        )
      })}
    </ol>
  )
}

export function SpecimenPages({ onOpenDecision }: { onOpenDecision: (number: DecisionNumber) => void }) {
  return (
    <PageBody className="pb-12">
      {PAGE_KINDS.map(({ title, usedBy, legend, legendPlace, Frame }) => (
        <Section key={title} title={title} description={`Used by: ${usedBy}`}>
          <div
            data-specimen-page={title}
            className={cn(
              'grid items-start gap-x-6 gap-y-3',
              legendPlace === 'beside' && 'lg:grid-cols-[minmax(0,1fr)_16rem]',
            )}
          >
            <Frame />
            <Legend entries={legend} place={legendPlace} onOpenDecision={onOpenDecision} />
          </div>
        </Section>
      ))}
    </PageBody>
  )
}
