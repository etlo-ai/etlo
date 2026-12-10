import { AgentIcon } from '~/components/agent-icon'
import { Fragment, type ComponentType, type KeyboardEvent } from 'react'
import { UnfoldHorizontalIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { ChipGroup } from '~/components/ui/chip-group'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { Separator } from '~/components/ui/separator'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { isWidget } from '~/features/dashboard/blocks'
import { BlockMenu } from '~/features/dashboard-editor/canvas/block-menu'
import { offeredTypes, retype } from '~/features/dashboard-editor/settings/chart-style'
import { withWidth } from '~/features/dashboard-editor/draft/draft'
import { PaletteSwatches, paletteOf, palettePatch } from '~/features/dashboard-editor/settings/palette-picker'
import { WIDTHS } from '~/features/dashboard-editor/settings/size-section'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import { toolbarPlacement } from '~/features/dashboard-editor/canvas/toolbar-placement'
import { WIDGET_TYPE } from '~/features/dashboard-editor/settings/widget-types'
import { observeChildren, observeResize } from '~/lib/browser'
import { PALETTE_IDS, PALETTES } from '~/features/dashboard/widgets/palettes'
import type { BlockDef, BlockWidth, WidgetPalette } from '~/lib/engine'
import { cn } from '~/lib/cn'

interface ToolbarProps {
  editor: DashboardEditor
  block: BlockDef
}

interface ToolbarGroup {
  key: string
  Group: ComponentType<ToolbarProps>
}

function toolbarGroups({ editor, block }: ToolbarProps): ToolbarGroup[] {
  const groups: ToolbarGroup[] = []
  if (isWidget(block) && offeredTypes(block, resultOf(editor, block.id)).length > 1) {
    groups.push({ key: 'type', Group: ChartTypeChips })
  }
  if (isWidget(block)) groups.push({ key: 'palette', Group: PaletteMenu })
  groups.push({ key: 'width', Group: WidthMenu }, { key: 'ask', Group: AskButton })
  groups.push({ key: 'more', Group: BlockMenu })
  return groups
}

const resultOf = (editor: DashboardEditor, id: string) => editor.widgets?.find((result) => result.id === id)

export function BlockToolbar({ editor, block }: ToolbarProps) {
  const stop = (event: KeyboardEvent) => {
    if (!event.metaKey && !event.ctrlKey && event.key !== 'Escape') event.stopPropagation()
  }
  return (
    <div
      ref={observeToolbar}
      data-editor-chrome
      role="toolbar"
      aria-label="Block"
      tabIndex={-1}
      onKeyDown={stop}
      className={cn(
        POPUP_SURFACE,
        'animate-in fade-in-0 zoom-in-95 absolute top-0 left-0 z-(--z-popup) flex w-max items-center gap-1 rounded-xl p-1.5 whitespace-nowrap duration-100',
      )}
    >
      {toolbarGroups({ editor, block }).map(({ key, Group }, index) => (
        <Fragment key={key}>
          {index > 0 && <Separator orientation="vertical" className="mx-1 h-5" />}
          <Group editor={editor} block={block} />
        </Fragment>
      ))}
    </div>
  )
}

function placeToolbar(toolbar: HTMLDivElement) {
  const frame = toolbar.parentElement
  const canvas = frame?.closest('[data-dashboard-canvas]')
  if (!frame || !canvas) return
  const tag = frame.querySelector(':scope > [data-agent-change-tag]')?.getBoundingClientRect()
  const block = frame.getBoundingClientRect()
  // Chromium: getBoundingClientRect keeps the fraction offsetWidth rounds away, so a toolbar ending at the canvas's edge stays inside it.
  const size = toolbar.getBoundingClientRect()
  const { x, y } = toolbarPlacement({
    block,
    canvas: canvas.getBoundingClientRect(),
    toolbar: size,
    tag,
    firstLine: lineUnder(frame, block.top + size.height / 2),
  })
  toolbar.style.left = `${x}px`
  toolbar.style.top = `${y}px`
}

function observeToolbar(toolbar: HTMLDivElement | null) {
  if (!toolbar) return
  placeToolbar(toolbar)
  const frame = toolbar.parentElement
  const canvas = frame?.closest('[data-dashboard-canvas]')
  if (!frame || !canvas) return
  const place = () => placeToolbar(toolbar)
  const stopResize = observeResize([toolbar, frame, canvas], place)
  const stopChildren = observeChildren(frame, place)
  return () => {
    stopResize()
    stopChildren()
  }
}

const LINE_LEADING_PX = 4

function lineUnder(frame: Element, bandBottom: number) {
  const walker = document.createTreeWalker(frame, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.textContent?.trim() && !node.parentElement?.closest('[data-editor-chrome]')
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT,
  })
  const text = walker.nextNode()
  if (!text) return undefined
  const range = document.createRange()
  range.selectNodeContents(text)
  const line = range.getClientRects()[0]
  if (!line || line.top + LINE_LEADING_PX >= bandBottom) return undefined
  return { right: line.right }
}

function ChartTypeChips({ editor, block }: ToolbarProps) {
  if (!isWidget(block)) return null
  return (
    <ChipGroup
      aria-label="Chart type"
      size="sm"
      className="flex-nowrap"
      value={block.type}
      options={offeredTypes(block, resultOf(editor, block.id)).map((type) => {
        const { Icon, label } = WIDGET_TYPE[type]
        return { value: type, label: <Icon />, tooltip: label }
      })}
      onValueChange={(type) => editor.updateWidget(block.id, retype(block, type))}
    />
  )
}

function PaletteMenu({ editor, block }: ToolbarProps) {
  if (!isWidget(block)) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" aria-label="Colors" tooltip="Colors">
            <PaletteSwatches palette={paletteOf(block)} className="h-4 w-9 gap-px rounded-xs" />
          </Button>
        }
      />
      <DropdownMenuContent className="w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Palette</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={paletteOf(block)}
            onValueChange={(palette) =>
              editor.updateWidget(block.id, palettePatch(palette as WidgetPalette, block))
            }
          >
            {PALETTE_IDS.map((id) => (
              <DropdownMenuRadioItem key={id} value={id} closeOnSelect>
                <PaletteSwatches palette={id} className="h-3.5 w-12 gap-px rounded-xs" />
                {PALETTES[id].name}
                {PALETTES[id].tonal && <span className="text-muted-foreground ml-auto text-xs">Tonal</span>}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function WidthMenu({ editor, block }: ToolbarProps) {
  const current = WIDTHS.find((width) => width.value === block.width)
  const setWidth = (width: BlockWidth) => {
    if (editor.definition) editor.apply(withWidth(editor.definition, block.id, width))
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" aria-label="Width" tooltip="Width">
            <UnfoldHorizontalIcon data-icon="inline-start" />
            {current?.label}
          </Button>
        }
      />
      <DropdownMenuContent className="w-40">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Width</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={block.width}
            onValueChange={(width) => setWidth(width as BlockWidth)}
          >
            {WIDTHS.map((width) => (
              <DropdownMenuRadioItem key={width.value} value={width.value} closeOnSelect>
                {width.tooltip}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function AskButton({ editor }: ToolbarProps) {
  return (
    <Button variant="ghost" onClick={() => editor.prefillAgent('')}>
      <AgentIcon data-icon="inline-start" />
      Ask
    </Button>
  )
}
