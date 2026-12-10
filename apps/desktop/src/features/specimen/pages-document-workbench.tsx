import { Undo2Icon } from 'lucide-react'
import { ModelIcon } from '~/components/icons'
import { AgentIcon } from '~/components/agent-icon'
import { BackButton } from '~/components/back-button'
import { GroupLabel } from '~/components/group-label'
import { KeyValueRow } from '~/components/key-value-row'
import { PageBody } from '~/components/page-body'
import { PageTitle } from '~/components/page-title'
import { Section } from '~/components/section'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '~/components/ui/card'
import { ItemButton } from '~/components/ui/item'
import { PageHeader, PageHeaderLeading, PageHeaderTitle } from '~/components/ui/page-header'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { TabCount, Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { toast } from '~/components/ui/toast'
import { Marked, Marker, PageFrame, type LegendEntry } from '~/features/specimen/specimen-furniture'
import { SAMPLE_CHANGES, type SampleChange } from '~/features/specimen/specimen-sample'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { plural } from '~/lib/format'
import { createStore } from '~/lib/store'

const noop = () => undefined

export const DOCUMENT_LEGEND: readonly LegendEntry[] = [
  { what: 'Back sits in the bar, where the list title was; PageTitle below', decision: 6 },
  { what: 'The only 24px text; eyebrow and description step down in ink, not size', decision: 1 },
  { what: '32 from the title block to the first section', decision: 3 },
  { what: 'Cards stay separate tiles, 24 apart', decision: 5 },
  { what: 'Label and value rows are KeyValueRow, as they are', decision: 8 },
]

const QUERY = `select date_trunc('month', paid_at) as month, sum(amount) as revenue
from raw.stripe.invoices
where status = 'paid'
group by 1`

export function DocumentFrame() {
  return (
    <PageFrame>
      <Marked n={1}>
        <PageHeader>
          <PageHeaderLeading hasBack>
            <BackButton labelled to="Metrics" onClick={noop} />
          </PageHeaderLeading>
        </PageHeader>
      </Marked>
      <PageBody width="full">
        <div className="flex flex-col gap-6">
          <Marked n={2}>
            <PageTitle
              eyebrow={
                <>
                  <span>Revenue</span>
                  <span aria-hidden className="text-faint-foreground">
                    ·
                  </span>
                  <span>Updated 5m ago</span>
                </>
              }
              description="Recognised revenue from paid invoices, per calendar month."
              actions={
                <>
                  <Button>Explore</Button>
                  <Button variant="outline">
                    <AgentIcon data-icon="inline-start" />
                    Edit
                  </Button>
                </>
              }
            >
              Monthly revenue
            </PageTitle>
          </Marked>
        </div>
        <Marked n={3}>
          <Section title="Definition">
            <Marked n={4}>
              <div className="grid gap-6 md:grid-cols-2">
                <Card>
                  <CardHeader>
                    <CardTitle>This month</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <span className="font-heading text-2xl font-semibold tracking-[-0.01em] tabular-nums">
                      $184,300
                    </span>
                  </CardContent>
                </Card>
                <Card>
                  <CardContent>
                    <Marked n={5} spot="corner">
                      <div className="flex flex-col">
                        <KeyValueRow label="Measure">Sum of amount</KeyValueRow>
                        <KeyValueRow label="Table">
                          <span className="font-mono">stripe.invoices</span>
                        </KeyValueRow>
                        <KeyValueRow label="Time">paid_at, by month</KeyValueRow>
                      </div>
                    </Marked>
                  </CardContent>
                </Card>
              </div>
            </Marked>
          </Section>
        </Marked>
        <Section title="Query">
          <Panel>
            <PanelHeader>
              <span className="text-xs font-medium">SQL</span>
            </PanelHeader>
            <pre className="overflow-x-auto p-4 font-mono text-xs">{QUERY}</pre>
          </Panel>
        </Section>
      </PageBody>
    </PageFrame>
  )
}

export const WORKBENCH_LEGEND: readonly LegendEntry[] = [
  { what: 'The bar runs the full width of a workbench', decision: 6 },
  { what: 'One count per list, in its tab', decision: 7 },
  { what: 'A divider, not a frame, parts the rail from the detail pane', decision: 2 },
  { what: 'The current row is filled bg-muted; hover the others for bg-subtle', decision: 9 },
  { what: 'Title, then meta in muted ink with faint separators', decision: 1 },
  { what: 'A panel per file; its 36px header is a bg-subtle strip', decision: 2 },
]

type ChangeFilter = 'all' | SampleChange['kind']

const createWorkbenchStore = () =>
  createStore({ filter: 'all' as ChangeFilter, selectedId: SAMPLE_CHANGES[0]?.id }, (read, publish) => ({
    setFilter: (filter: ChangeFilter) => publish({ ...read(), filter }),
    select: (selectedId: string) => publish({ ...read(), selectedId }),
  }))

const countOf = (kind: SampleChange['kind']) => SAMPLE_CHANGES.filter((change) => change.kind === kind).length

function ChangeRow({
  change,
  selected,
  onSelect,
}: {
  change: SampleChange
  selected: boolean
  onSelect: () => void
}) {
  return (
    <ItemButton size="sm" selected={selected} className="flex-nowrap items-start" onClick={onSelect}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui font-medium">{change.title}</span>
        <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
          <span className="truncate">{change.author}</span>
          <span aria-hidden className="text-faint-foreground">
            ·
          </span>
          <span className="shrink-0 tabular-nums">{change.ago}</span>
        </span>
      </span>
    </ItemButton>
  )
}

function FilePanel({ file }: { file: SampleChange['files'][number] }) {
  return (
    <Panel>
      <PanelHeader>
        <ModelIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="truncate font-mono text-xs">{file.path}</span>
        <Badge variant="outline">Edited</Badge>
        <span className="text-muted-foreground ms-auto text-xs tabular-nums">
          +{file.added} −{file.removed}
        </span>
      </PanelHeader>
      <div className="text-muted-foreground p-4 font-mono text-xs">
        {file.added} added and {file.removed} removed lines
      </div>
    </Panel>
  )
}

function ChangeDetail({ change }: { change: SampleChange }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="border-divider flex items-start justify-between gap-4 border-b px-6 py-4">
        <Marked n={5} className="flex min-w-0 flex-col gap-1.5">
          <span className="font-heading text-sm font-medium">{change.title}</span>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span>{change.author}</span>
            <span aria-hidden className="text-faint-foreground">
              ·
            </span>
            <span>{change.ago}</span>
            <span aria-hidden className="text-faint-foreground">
              ·
            </span>
            <span>{plural(change.files.length, 'file')}</span>
            <span aria-hidden className="text-faint-foreground">
              ·
            </span>
            <code className="font-mono">{change.id}</code>
          </div>
        </Marked>
        <Button variant="outline" onClick={() => toast({ title: 'Change undone', type: 'success' })}>
          <Undo2Icon data-icon="inline-start" />
          Undo
        </Button>
      </div>
      <div className="flex flex-col gap-3 p-6">
        {change.files.map((file, index) =>
          index === 0 ? (
            <Marked key={file.path} n={6}>
              <FilePanel file={file} />
            </Marked>
          ) : (
            <FilePanel key={file.path} file={file} />
          ),
        )}
      </div>
    </div>
  )
}

export function WorkbenchFrame() {
  const workbench = useLocalStore(createWorkbenchStore)
  const { filter, selectedId } = useStore(workbench)
  const shown = SAMPLE_CHANGES.filter((change) => filter === 'all' || change.kind === filter)
  const selected = shown.find((change) => change.id === selectedId) ?? shown[0]
  return (
    <PageFrame>
      <Marked n={1} spot="inset">
        <PageHeader>
          <PageHeaderLeading>
            <PageHeaderTitle>History</PageHeaderTitle>
          </PageHeaderLeading>
        </PageHeader>
      </Marked>
      <Marked n={2} spot="inset">
        <div className="border-divider flex items-center border-b px-6 py-3">
          <Tabs value={filter} onValueChange={(next) => workbench.setFilter(next as ChangeFilter)}>
            <TabsList variant="bar" aria-label="Changes shown">
              <TabsTrigger value="all">
                All <TabCount>{SAMPLE_CHANGES.length}</TabCount>
              </TabsTrigger>
              <TabsTrigger value="dashboard">
                Dashboards <TabCount>{countOf('dashboard')}</TabCount>
              </TabsTrigger>
              <TabsTrigger value="model">
                Models <TabCount>{countOf('model')}</TabCount>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      </Marked>
      <div className="relative flex min-h-0 flex-1">
        <nav
          aria-label="Sample changes"
          className="border-divider flex w-56 shrink-0 flex-col gap-1 border-r px-4 pb-3"
        >
          <div className="px-2 pt-4 pb-2">
            <GroupLabel as="h3">Today</GroupLabel>
          </div>
          <div className="flex flex-col gap-0.5">
            {shown.map((change) =>
              change.id === selected?.id ? (
                <Marked key={change.id} n={4} spot="corner">
                  <ChangeRow change={change} selected onSelect={() => workbench.select(change.id)} />
                </Marked>
              ) : (
                <ChangeRow
                  key={change.id}
                  change={change}
                  selected={false}
                  onSelect={() => workbench.select(change.id)}
                />
              ),
            )}
          </div>
        </nav>
        <Marker n={3} className="absolute bottom-3 left-56 z-(--z-sticky) -translate-x-1/2" />
        {selected && <ChangeDetail change={selected} />}
      </div>
    </PageFrame>
  )
}
