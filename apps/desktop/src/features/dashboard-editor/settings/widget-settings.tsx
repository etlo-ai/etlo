import { BehaviourIcon, DataSettingsIcon, ErrorIcon, StyleIcon } from '~/components/icons'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { paletteScope } from '~/features/dashboard/widgets/palettes'
import { BehaviourTab } from '~/features/dashboard-editor/settings/behaviour-tab'
import { DataTab } from '~/features/dashboard-editor/settings/data-tab'
import type { ApplyOptions } from '~/features/dashboard-editor/draft/draft'
import { QuerySettings } from '~/features/dashboard-editor/settings/query-settings'
import {
  HeadingInput,
  PanelHeader,
  SettingsSections,
} from '~/features/dashboard-editor/settings/settings-section'
import {
  createSettingsTabStore,
  type SettingsTab,
} from '~/features/dashboard-editor/settings/settings-stores'
import { StyleTab } from '~/features/dashboard-editor/settings/style-tab'
import { WIDGET_TYPE } from '~/features/dashboard-editor/settings/widget-types'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { DashboardFilter, WidgetData, WidgetDef } from '~/lib/engine'
import { Alert, AlertDescription } from '~/components/ui/alert'

export interface WidgetSectionProps {
  widget: WidgetDef
  data: WidgetData | undefined
  set: (patch: Partial<WidgetDef>, options?: ApplyOptions) => void
  syncedColors?: ReadonlyMap<string, string>
}

interface WidgetSettingsProps extends WidgetSectionProps {
  filters: readonly DashboardFilter[]
  onClose: () => void
  onSelectFilter: (id: string) => void
  askAgent: (text: string) => void
  prefillAgent: (text: string) => void
}

const MAX_DESCRIPTION = 280

const TABS = [
  { value: 'data', label: 'Data', Icon: DataSettingsIcon },
  { value: 'style', label: 'Style', Icon: StyleIcon },
  { value: 'behaviour', label: 'Behaviour', Icon: BehaviourIcon },
] as const

export function WidgetSettings({
  filters,
  onClose,
  onSelectFilter,
  askAgent,
  prefillAgent,
  ...props
}: WidgetSettingsProps) {
  const tabStore = useLocalStore(createSettingsTabStore)
  const tab = useStore(tabStore)
  const { Icon: TypeIcon, name } = WIDGET_TYPE[props.widget.type]
  return (
    <div className="flex min-h-full flex-col">
      <PanelHeader
        eyebrow={
          <>
            <TypeIcon />
            {name}
          </>
        }
        onClose={onClose}
      >
        <HeadingInput
          aria-label="Title"
          placeholder="Untitled"
          value={props.widget.title}
          onChange={(title) => props.set({ title }, { merge: `${props.widget.id}.title` })}
        />
        <HeadingInput
          tone="meta"
          aria-label="Description"
          value={props.widget.description ?? ''}
          placeholder="Add a description…"
          maxLength={MAX_DESCRIPTION}
          onChange={(description) =>
            props.set({ description: description || undefined }, { merge: `${props.widget.id}.description` })
          }
        />
      </PanelHeader>
      {props.data?.error && <WidgetProblem message={props.data.error} />}
      <Tabs
        value={tab}
        onValueChange={(next) => tabStore.select(next as SettingsTab)}
        className="flex-1 gap-0"
      >
        <div className="bg-background border-divider sticky top-0 z-(--z-sticky) border-b px-6 pb-3">
          <TabsList variant="bar" {...paletteScope(props.widget.palette)} className="grid w-full grid-cols-3">
            {TABS.map(({ value, label, Icon }) => (
              <TabsTrigger key={value} value={value} className="justify-center">
                <Icon />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {/* React: key each tab body by widget id so per-widget drag/input/disclosure state resets on switch while tabStore keeps the selected tab. */}
        <TabsContent value="data">
          <DataTab key={props.widget.id} {...props} prefillAgent={prefillAgent} />
        </TabsContent>
        <TabsContent value="style">
          <SettingsSections key={props.widget.id}>
            <StyleTab {...props} />
            <QuerySettings
              widget={props.widget}
              data={props.data}
              askAgent={askAgent}
              prefillAgent={prefillAgent}
            />
          </SettingsSections>
        </TabsContent>
        <TabsContent value="behaviour">
          <BehaviourTab key={props.widget.id} {...props} filters={filters} onSelectFilter={onSelectFilter} />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function WidgetProblem({ message }: { message: string }) {
  return (
    <Alert variant="destructive" className="mx-6 mb-4 w-auto">
      <ErrorIcon />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}
