import type { ComponentType } from 'react'
import { Heading2Icon, MinusIcon, PilcrowIcon, PlusIcon } from 'lucide-react'
import { BarChartIcon, InfoIcon, KpiIcon, TableIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { textBlock, type TextKind } from '~/features/dashboard-editor/draft/draft'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'

interface WidgetItem {
  label: string
  icon: ComponentType
  request: string
}

const WIDGETS: WidgetItem[] = [
  { label: 'Number', icon: KpiIcon, request: 'Add a number showing ' },
  { label: 'Chart', icon: BarChartIcon, request: 'Add a chart of ' },
  { label: 'Table', icon: TableIcon, request: 'Add a table listing ' },
]

const TEXTS: { kind: TextKind; label: string; icon: ComponentType }[] = [
  { kind: 'heading', label: 'Heading', icon: Heading2Icon },
  { kind: 'text', label: 'Text', icon: PilcrowIcon },
  { kind: 'callout', label: 'Callout', icon: InfoIcon },
  { kind: 'divider', label: 'Divider', icon: MinusIcon },
]

export function AddMenu({ editor }: { editor: DashboardEditor }) {
  const { definition } = editor
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="outline" className="ml-1" disabled={!definition || editor.busy}>
            <PlusIcon data-icon="inline-start" />
            Add
          </Button>
        }
      />
      <DropdownMenuContent align="start" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Data · the agent writes the query</DropdownMenuLabel>
          {WIDGETS.map(({ label, icon: Icon, request }) => (
            <DropdownMenuItem key={label} onClick={() => editor.prefillAgent(request)}>
              <Icon />
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Text</DropdownMenuLabel>
          {TEXTS.map(({ kind, label, icon: Icon }) => (
            <DropdownMenuItem
              key={kind}
              onClick={() => definition && editor.addBlock(textBlock(definition, kind))}
            >
              <Icon />
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
