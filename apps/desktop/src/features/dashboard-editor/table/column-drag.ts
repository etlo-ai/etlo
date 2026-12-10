import type { ComponentProps } from 'react'
import { KeyboardSensor, PointerSensor, type DragDropProvider } from '@dnd-kit/react'
import { isSortable, type useSortable } from '@dnd-kit/react/sortable'
import { Accessibility, PointerActivationConstraints, type Draggable } from '@dnd-kit/dom'
import { OptimisticSortingPlugin } from '@dnd-kit/dom/sortable'

const DRAG_AFTER_PX = 4

export const COLUMN_SENSORS = [
  PointerSensor.configure({
    activationConstraints: () => [new PointerActivationConstraints.Distance({ value: DRAG_AFTER_PX })],
  }),
  KeyboardSensor,
]

function sourceLabel(source: Draggable | null) {
  const label: unknown = source?.data.label
  return typeof label === 'string' ? label : 'The column'
}

function sourcePosition(source: Draggable | null) {
  return isSortable(source) ? `position ${source.index + 1}` : 'its place'
}

type AccessibilityOptions = NonNullable<ConstructorParameters<typeof Accessibility>[1]>
const ACCESSIBILITY: AccessibilityOptions = {
  screenReaderInstructions: {
    draggable:
      'Press Space to pick up the column. Use the arrow keys to move it, Space to drop it and Escape to cancel.',
  },
  announcements: {
    dragstart: ({ operation }) => `Picked up ${sourceLabel(operation.source)}.`,
    dragover: ({ operation }) =>
      `${sourceLabel(operation.source)} is now in ${sourcePosition(operation.source)}.`,
    dragend: ({ operation, canceled }) =>
      canceled
        ? `Move cancelled. ${sourceLabel(operation.source)} stays where it was.`
        : `${sourceLabel(operation.source)} dropped in ${sourcePosition(operation.source)}.`,
  },
}

export const COLUMN_DRAG_PLUGINS: ComponentProps<typeof DragDropProvider>['plugins'] = (defaults) =>
  defaults.map((plugin) => (plugin === Accessibility ? Accessibility.configure(ACCESSIBILITY) : plugin))

type SortablePlugins = NonNullable<Parameters<typeof useSortable>[0]['plugins']>

// dnd-kit: OptimisticSortingPlugin moves the rows' elements in the DOM on drag-over, which the list's onDragOver already does through React.
export const COLUMN_SORTABLE_PLUGINS: SortablePlugins = (defaults) =>
  defaults.filter((plugin) => plugin !== OptimisticSortingPlugin)
