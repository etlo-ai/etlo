import type { ReactNode } from 'react'
import { PageBody } from '~/components/page-body'
import { Section } from '~/components/section'
import { Status } from '~/components/status'
import { Card, CardContent } from '~/components/ui/card'
import { ItemButton } from '~/components/ui/item'
import { Panel } from '~/components/ui/panel'
import { Separator } from '~/components/ui/separator'
import { SkeletonDemo, DepthDemo } from '~/features/specimen/decisions-depth-skeleton'
import { FactsDemo, PartsDemo } from '~/features/specimen/decisions-facts-parts'
import { InkDemo, LinesAndFillsDemo } from '~/features/specimen/decisions-ink-lines'
import { DensityDemo, SpacingDemo } from '~/features/specimen/decisions-spacing-density'
import { FeedbackDemo, StatesDemo } from '~/features/specimen/decisions-states-feedback'
import {
  DECISIONS,
  TIE_BREAKER,
  type Decision,
  type DecisionNumber,
} from '~/features/specimen/design-decisions'
import { Example } from '~/features/specimen/specimen-furniture'
import { RuleText, sourceDetails } from '~/features/specimen/specimen-parts'
import { SAMPLE_SOURCES, type SampleSource } from '~/features/specimen/specimen-sample'
import type { SpecimenState, SpecimenStore } from '~/features/specimen/specimen-store'

const DEMOS: Record<DecisionNumber, () => ReactNode> = {
  1: InkDemo,
  2: LinesAndFillsDemo,
  3: SpacingDemo,
  4: DensityDemo,
  5: DepthDemo,
  6: SkeletonDemo,
  7: FactsDemo,
  8: PartsDemo,
  9: StatesDemo,
  10: FeedbackDemo,
}

function Rule({ text }: { text: string }) {
  return (
    <p className="text-muted-foreground max-w-3xl text-ui text-pretty">
      <RuleText text={text} />
    </p>
  )
}

interface DecisionBlockProps {
  decision: Decision
  scrollTo: SpecimenState['scrollTo']
  onArrived: () => void
}

function DecisionBlock({ decision, scrollTo, onArrived }: DecisionBlockProps) {
  const Demo = DEMOS[decision.number]
  return (
    <div
      data-specimen-decision={decision.number}
      ref={(node) => {
        if (!node || scrollTo !== decision.number) return
        node.scrollIntoView({ block: 'start' })
        onArrived()
      }}
      className="grid scroll-mt-6 grid-cols-[1.5rem_minmax(0,1fr)] items-baseline gap-x-3"
    >
      <span className="text-faint-foreground font-heading text-sm tabular-nums">{decision.number}</span>
      <Section title={decision.name}>
        <Rule text={decision.rule} />
        <Demo />
      </Section>
    </div>
  )
}

const TILES: readonly SampleSource[] = SAMPLE_SOURCES.slice(1)

function RoomyList() {
  return (
    <div className="flex flex-col gap-3">
      {TILES.map((source) => (
        <Card key={source.id}>
          <CardContent className="flex items-center gap-3">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-ui font-medium">{source.name}</span>
              <span className="text-muted-foreground text-xs tabular-nums">{sourceDetails(source)}</span>
            </div>
            <Status tone={source.status.tone} label={source.status.label} pending={source.status.pending} />
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

function SqueezedList() {
  return (
    <Panel>
      <div className="divide-divider flex flex-col divide-y">
        {TILES.map((source) => (
          <ItemButton key={source.id} size="row">
            <span className="truncate font-medium">{source.name}</span>
            <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs tabular-nums">
              {sourceDetails(source)}
            </span>
            <Status tone={source.status.tone} label={source.status.label} pending={source.status.pending} />
          </ItemButton>
        ))}
      </div>
    </Panel>
  )
}

function TieBreaker() {
  return (
    <div data-specimen-decision="tie-breaker" className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3">
      <span />
      <Section title={TIE_BREAKER.name}>
        <Rule text={`${TIE_BREAKER.rule.charAt(0).toUpperCase()}${TIE_BREAKER.rule.slice(1)}`} />
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <Example label="The list at its real spacing: separate tiles, 16 inside, 12 between">
            <RoomyList />
          </Example>
          <Example wrong label="the same list squeezed into one frame of 28px rows">
            <SqueezedList />
          </Example>
        </div>
      </Section>
    </div>
  )
}

interface SpecimenDecisionsProps {
  scrollTo: SpecimenState['scrollTo']
  onArrived: SpecimenStore['arrived']
}

export function SpecimenDecisions({ scrollTo, onArrived }: SpecimenDecisionsProps) {
  return (
    <PageBody className="pb-12">
      {DECISIONS.map((decision) => (
        <div key={decision.number} className="contents">
          <DecisionBlock decision={decision} scrollTo={scrollTo} onArrived={onArrived} />
          <Separator />
        </div>
      ))}
      <TieBreaker />
    </PageBody>
  )
}
