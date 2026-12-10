import type { ComponentProps } from 'react'
import { KeyboardSensor, PointerSensor, type DragDropProvider, type DragEndEvent } from '@dnd-kit/react'
import {
  Accessibility,
  Feedback,
  PointerActivationConstraints,
  type DragDropManager,
  type Draggable,
  type Droppable,
} from '@dnd-kit/dom'

const DRAG_AFTER_PX = 5

const SIDEBAR_CANCEL_ANIMATION = {
  duration: 150,
  easing: 'cubic-bezier(0.2, 0, 0, 1)',
} as const

export interface DashboardDragData {
  dashboardId: string
  label: string
  pinned: boolean
  currentFolderId: string | undefined
}

export type SidebarDropData =
  | { kind: 'folder'; folderId: string; label: string }
  | { kind: 'ungrouped'; label: string }
  | { kind: 'header'; label: string }
  | { kind: 'pinned'; label: string }

export function dashboardDragDataOf(
  source: { readonly data: Record<string, unknown> } | null | undefined,
): DashboardDragData | null {
  const data = source?.data as Partial<DashboardDragData> | undefined
  if (!data || typeof data.dashboardId !== 'string' || typeof data.label !== 'string') return null
  return {
    dashboardId: data.dashboardId,
    label: data.label,
    pinned: data.pinned === true,
    currentFolderId: typeof data.currentFolderId === 'string' ? data.currentFolderId : undefined,
  }
}

export function sidebarDropDataOf(target: Droppable | null | undefined): SidebarDropData | null {
  const data = target?.data as Partial<SidebarDropData> | undefined
  if (!data || typeof data.kind !== 'string' || typeof data.label !== 'string') return null
  if (data.kind === 'folder') {
    return typeof data.folderId === 'string'
      ? { kind: 'folder', folderId: data.folderId, label: data.label }
      : null
  }
  if (data.kind === 'ungrouped' || data.kind === 'header' || data.kind === 'pinned') {
    return { kind: data.kind, label: data.label }
  }
  return null
}

export function setDropAnimationForOutcome(event: DragEndEvent, manager: DragDropManager) {
  const feedback = manager.plugins.find((plugin): plugin is Feedback => plugin instanceof Feedback)
  if (!feedback) return
  const validDrop = !event.canceled && event.operation.target != null
  feedback.dropAnimation = validDrop ? null : SIDEBAR_CANCEL_ANIMATION
}

function sourceLabel(source: Draggable | null) {
  return dashboardDragDataOf(source)?.label ?? 'The dashboard'
}

function targetLabel(target: Droppable | null) {
  return sidebarDropDataOf(target)?.label ?? 'its place'
}

export const SIDEBAR_DRAG_SENSORS = [
  PointerSensor.configure({
    activationConstraints: () => [new PointerActivationConstraints.Distance({ value: DRAG_AFTER_PX })],
  }),
  KeyboardSensor,
]

type AccessibilityOptions = NonNullable<ConstructorParameters<typeof Accessibility>[1]>
const ACCESSIBILITY: AccessibilityOptions = {
  screenReaderInstructions: {
    draggable:
      'Press Space to pick up the dashboard. Use the arrow keys to move it, Space to drop it and Escape to cancel.',
  },
  announcements: {
    dragstart: ({ operation }) => `Picked up ${sourceLabel(operation.source)}.`,
    dragover: ({ operation }) =>
      operation.target
        ? `${sourceLabel(operation.source)} is over ${targetLabel(operation.target)}.`
        : `${sourceLabel(operation.source)} is outside any drop target.`,
    dragend: ({ operation, canceled }) =>
      canceled || !operation.target
        ? `Move cancelled. ${sourceLabel(operation.source)} stays where it was.`
        : `${sourceLabel(operation.source)} dropped on ${targetLabel(operation.target)}.`,
  },
}

export const SIDEBAR_DRAG_PLUGINS: ComponentProps<typeof DragDropProvider>['plugins'] = (defaults) =>
  defaults.map((plugin) => {
    if (plugin === Accessibility) return Accessibility.configure(ACCESSIBILITY)
    if (plugin === Feedback) {
      return Feedback.configure({ feedback: 'clone', dropAnimation: SIDEBAR_CANCEL_ANIMATION })
    }
    return plugin
  })
