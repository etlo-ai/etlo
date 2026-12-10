import {
  useCallback,
  useMemo,
  useRef,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { DragDropProvider, KeyboardSensor, PointerSensor, type DragEndEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import { Accessibility, PointerActivationConstraints, type Draggable } from '@dnd-kit/dom'
import { OptimisticSortingPlugin } from '@dnd-kit/dom/sortable'
import { move } from '@dnd-kit/helpers'
import { GripVerticalIcon } from 'lucide-react'
import { blockTitle, isWidget, NARROW_WIDTH, narrowWidth, resizeByKey } from '~/features/dashboard/blocks'
import { ViewportBlock } from '~/features/dashboard/viewport-block'
import {
  blockContainerStyle,
  createBlockVisibilityStore,
  createViewportObserver,
  initialEagerBlockIds,
  type ViewportObserver,
} from '~/features/dashboard/viewport-priority'
import { viewportHeight } from '~/lib/browser'
import { useLatestReader } from '~/hooks/use-latest-reader'
import { WindowResizingProvider } from '~/features/dashboard/widgets/chart-animation'
import {
  createDashboardDocumentStore,
  createMeasuredWidthStore,
} from '~/features/dashboard/dashboard-document-store'
import {
  useLiveValueDashboard,
  useReadLiveValueDashboard,
} from '~/features/dashboard/text/live-value-context'
import { BLOCK_ID_ATTRIBUTE } from '~/features/dashboard/text/live-value-go-to'
import { measureOnResize } from '~/hooks/use-element-width'
import { ResizeHandles, type ResizeEvents } from '~/features/dashboard/resize-handles'
import { useLocalStore, useSelector, useStore } from '~/lib/effect-store'
import type { BlockDef, BlockHeight, BlockLayout } from '~/lib/engine'
import { cn } from '~/lib/cn'

export interface DragHandle {
  anchor: RefObject<HTMLButtonElement | null>
  block: BlockDef
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
}

export function BlockHandle({ handle, className }: { handle: DragHandle; className?: string }) {
  // React: the compiler treats an object whose member is passed as a ref as a ref itself, and won't compile reads
  // of it during render.
  const { anchor, block, onKeyDown } = handle
  const liveValues = useLiveValueDashboard()
  const title = blockTitle(block, liveValues)
  return (
    <button
      type="button"
      ref={anchor}
      onKeyDown={onKeyDown}
      data-block-handle=""
      aria-label={`Move ${title} (Shift and arrow keys resize it)`}
      className={cn('group/handle absolute inset-0 z-1 cursor-grab rounded-lg outline-none', className)}
    >
      <GripVerticalIcon
        aria-hidden
        className="text-muted-foreground absolute top-3 right-3 size-4 opacity-0 transition-opacity duration-100 group-hover:opacity-100 group-focus-visible/handle:opacity-100"
      />
    </button>
  )
}

interface DashboardDocumentProps {
  blocks: BlockDef[]
  layout: BlockLayout[]
  editing: boolean
  onLayoutChange: (layout: BlockLayout[]) => void
  children: (block: BlockDef, handle: DragHandle | undefined) => ReactNode
}

const PAGE_BODY_MAX_WIDTH_PX = 1024
const PAGE_BODY_HORIZONTAL_PADDING_PX = 64

function initialScrollPaneContentWidth(): number | undefined {
  if (typeof document === 'undefined') return undefined
  const pane = document.querySelector('[data-scroll-pane]')
  if (!pane || pane.clientWidth <= 0) return undefined
  return Math.max(0, Math.min(pane.clientWidth, PAGE_BODY_MAX_WIDTH_PX) - PAGE_BODY_HORIZONTAL_PADDING_PX)
}

function useMeasuredNarrow() {
  const widthStore = useLocalStore(() => createMeasuredWidthStore(initialScrollPaneContentWidth()))
  const mounted = useSelector(widthStore, (width) => width !== undefined)
  const narrow = useSelector(widthStore, (width) => width !== undefined && width < NARROW_WIDTH)
  const containerRef = (node: HTMLDivElement | null) => {
    if (!node) return
    return measureOnResize(node, () => {
      if (node.clientWidth > 0 || widthStore.getSnapshot() === undefined) widthStore.measure(node.clientWidth)
    })
  }
  return { containerRef, widthStore, mounted, narrow }
}

const CLICK_SLOP_PX = 4

const SENSORS = [
  PointerSensor.configure({
    activationConstraints: () => [new PointerActivationConstraints.Distance({ value: CLICK_SLOP_PX })],
  }),
  KeyboardSensor,
]

function sourceTitle(source: Draggable | null) {
  const title: unknown = source?.data.title
  return typeof title === 'string' ? title : 'Block'
}

function sourcePosition(source: Draggable | null) {
  return isSortable(source) ? `position ${source.index + 1}` : 'its position'
}

// dnd-kit: `Accessibility.configure` takes untyped options.
type AccessibilityOptions = NonNullable<ConstructorParameters<typeof Accessibility>[1]>
const ACCESSIBILITY: AccessibilityOptions = {
  screenReaderInstructions: {
    draggable:
      'Press Space to pick up the block. Use the arrow keys to move it, Space to drop it and Escape to cancel. Shift and arrow keys resize it.',
  },
  announcements: {
    dragstart: ({ operation }) => `Picked up ${sourceTitle(operation.source)}.`,
    dragover: ({ operation }) =>
      `${sourceTitle(operation.source)} is now in ${sourcePosition(operation.source)}.`,
    dragend: ({ operation, canceled }) =>
      canceled
        ? `Move cancelled. ${sourceTitle(operation.source)} stays where it was.`
        : `${sourceTitle(operation.source)} dropped in ${sourcePosition(operation.source)}.`,
  },
}
const PLUGINS: ComponentProps<typeof DragDropProvider>['plugins'] = (defaults) =>
  defaults.map((plugin) => (plugin === Accessibility ? Accessibility.configure(ACCESSIBILITY) : plugin))

export function DashboardDocument({
  blocks,
  layout,
  editing,
  onLayoutChange,
  children,
}: DashboardDocumentProps) {
  const { containerRef, widthStore, mounted, narrow } = useMeasuredNarrow()
  const documentStore = useLocalStore(createDashboardDocumentStore)
  const viewportObserver = useLocalStore(() => createViewportObserver())
  const readLiveValues = useReadLiveValueDashboard()
  const { dragging, announcement, gestureLayout } = useStore(documentStore)
  const shown = gestureLayout ?? layout

  const canEdit = editing && !narrow
  const blocksById = new Map(blocks.map((block) => [block.id, block]))
  const ordered: { block: BlockDef; item: BlockLayout }[] = []
  for (const item of shown) {
    const block = blocksById.get(item.id)
    if (block) ordered.push({ block, item })
  }
  const eagerIds = initialEagerBlockIds(
    ordered.map(({ block, item }) => ({
      id: block.id,
      widget: isWidget(block),
      width: narrow ? narrowWidth(item.width) : item.width,
      height: item.height ?? 'medium',
    })),
    viewportHeight(),
  )

  function resize(block: BlockDef, item: BlockLayout, size: Partial<Omit<BlockLayout, 'id'>>) {
    documentStore.resize(item.id, blockTitle(block, readLiveValues()), size, layout, onLayoutChange)
  }

  function onDragEnd(event: DragEndEvent) {
    documentStore.endDrag(event.canceled, layout, onLayoutChange)
  }

  return (
    <div ref={containerRef}>
      <WindowResizingProvider widthStore={widthStore}>
        <DragDropProvider
          sensors={SENSORS}
          plugins={PLUGINS}
          onDragStart={() => documentStore.startDrag(layout)}
          onDragOver={(event) => documentStore.previewLayout(move(shown, event))}
          onDragEnd={onDragEnd}
        >
          {/* dnd-kit: auto-scroll scrolls the scrollable ancestors of the element under the pointer, and over a
              table that is the table's own scroll area, not the page. */}
          <div
            data-dashboard-canvas=""
            className={cn('grid grid-cols-12 items-start gap-4', dragging && '[&>*>*]:pointer-events-none')}
          >
            {mounted &&
              ordered.map(({ block, item }, index) => (
                <Block
                  key={block.id}
                  block={block}
                  item={item}
                  index={index}
                  narrow={narrow}
                  editing={canEdit}
                  dragging={dragging}
                  initiallyVisible={eagerIds.has(block.id)}
                  viewportObserver={viewportObserver}
                  onResize={(size) => resize(block, item, size)}
                  onResizeStart={() => documentStore.startResize(layout)}
                  onResizeEnd={() => documentStore.endResize(layout, onLayoutChange)}
                >
                  {children}
                </Block>
              ))}
          </div>
        </DragDropProvider>
      </WindowResizingProvider>
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>
    </div>
  )
}

interface BlockProps extends ResizeEvents {
  block: BlockDef
  item: BlockLayout
  index: number
  narrow: boolean
  editing: boolean
  dragging: boolean
  initiallyVisible: boolean
  viewportObserver: ViewportObserver
  children: (block: BlockDef, handle: DragHandle | undefined) => ReactNode
}

function Block({
  block,
  item,
  index,
  narrow,
  editing,
  dragging,
  initiallyVisible,
  viewportObserver,
  children,
  ...resize
}: BlockProps) {
  const { onResize } = resize
  const wrapperRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<HTMLButtonElement>(null)
  const visibility = useLocalStore(() => createBlockVisibilityStore(viewportObserver, initiallyVisible))
  const widget = isWidget(block)
  const width = narrow ? narrowWidth(item.width) : item.width
  const height: BlockHeight = item.height ?? 'medium'
  const { style, isolateOffScreen } = blockContainerStyle({ widget, width, height, editing, dragging })

  // React: the compiler won't memoize a closure that reads a ref.
  const readLatest = useLatestReader({ item, dragging, onResize })
  // oxlint-disable-next-line etlo/no-manual-memo -- Widget's memo keys on the handle's identity, including in tests without the React Compiler
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const current = readLatest()
      if (!event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || current.dragging) return
      const size = resizeByKey(current.item, event.key)
      if (!size) return
      event.preventDefault()
      current.onResize(size)
    },
    [readLatest],
  )
  // oxlint-disable-next-line etlo/no-manual-memo -- Widget's memo keys on the handle's identity, so the object stays stable when props are unchanged
  const handle = useMemo<DragHandle | undefined>(
    () => (editing ? { anchor: handleRef, block, onKeyDown } : undefined),
    [editing, block, onKeyDown],
  )

  // oxlint-disable-next-line etlo/no-manual-memo -- keeps IntersectionObserver attached across editing toggles so exiting edit mode never unmounts on-screen blocks
  const blockRef = useCallback(
    (node: HTMLDivElement | null) => {
      wrapperRef.current = node
      return visibility.observe(node)
    },
    [visibility],
  )

  return (
    <div
      ref={blockRef}
      {...{ [BLOCK_ID_ATTRIBUTE]: block.id }}
      data-content-visibility={isolateOffScreen ? 'auto' : undefined}
      style={style}
      className={cn('group relative min-w-0', editing && 'rounded-lg data-[dnd-dragging]:shadow-md')}
    >
      <ViewportBlock visibility={visibility} immediate={editing || dragging}>
        {children(block, handle)}
      </ViewportBlock>
      {editing && (
        <SortableBlock
          index={index}
          block={block}
          item={item}
          widget={widget}
          wrapperRef={wrapperRef}
          handleRef={handleRef}
          dragging={dragging}
          {...resize}
        />
      )}
    </div>
  )
}

interface SortableBlockProps extends ResizeEvents {
  index: number
  block: BlockDef
  item: BlockLayout
  widget: boolean
  wrapperRef: RefObject<HTMLDivElement | null>
  handleRef: RefObject<HTMLButtonElement | null>
  dragging: boolean
}

const TRANSITION = { duration: 200, easing: 'ease' }

// dnd-kit: the OptimisticSortingPlugin reorders the sortable elements in the DOM itself on drag-over.
type SortablePlugins = NonNullable<Parameters<typeof useSortable>[0]['plugins']>
const SORTABLE_PLUGINS: SortablePlugins = (defaults) =>
  defaults.filter((plugin) => plugin !== OptimisticSortingPlugin)

function SortableBlock({
  index,
  block,
  item,
  widget,
  wrapperRef,
  handleRef,
  dragging,
  ...resize
}: SortableBlockProps) {
  const liveValues = useLiveValueDashboard()
  const title = blockTitle(block, liveValues)
  useSortable({
    id: item.id,
    index,
    element: wrapperRef,
    handle: handleRef,
    data: { title },
    transition: TRANSITION,
    plugins: SORTABLE_PLUGINS,
  })
  return <ResizeHandles item={item} widget={widget} wrapperRef={wrapperRef} dragging={dragging} {...resize} />
}
