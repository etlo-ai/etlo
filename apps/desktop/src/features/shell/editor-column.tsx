import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { AskedAbout } from '~/features/chat/chat-threads-reducer'
import {
  editorRequestStore,
  editorTargetOf,
  type EditorAgentRequest,
  type EditorTarget,
} from '~/features/shell/editor-request-store'
import { reportToShell } from '~/features/shell/shell'
import { useMount, useSelector } from '~/lib/effect-store'

export type { EditorAgentRequest, EditorTarget }

export type AskAgent = (text: string, about?: AskedAbout) => void

export interface EditorColumnSlotValue {
  settings: HTMLElement | null
  composer: HTMLElement | null
  askAgent: AskAgent
  prefillAgent: (text: string) => void
  askInNewChat: (text: string) => void
  prefillInNewChat: (text: string) => void
  roomToEdit: boolean
}

export const EditorColumnSlot = createContext<EditorColumnSlotValue | null>(null)

export function useEditorColumn(editorId: string, preview: boolean, request: EditorAgentRequest) {
  useMount(() => {
    reportToShell({ type: 'editor-opened', editorId, preview })
    editorRequestStore.open(request)
    return () => {
      editorRequestStore.close()
      reportToShell({ type: 'editor-closed' })
    }
  })
}

export function usePrefillAgent(): (text: string) => void {
  return useContext(EditorColumnSlot)?.prefillAgent ?? outsideApp
}

export function useAskAgent(): AskAgent {
  return useContext(EditorColumnSlot)?.askAgent ?? outsideApp
}

export function useAskInNewChat(): (text: string) => void {
  return useContext(EditorColumnSlot)?.askInNewChat ?? outsideApp
}

export function usePrefillInNewChat(): (text: string) => void {
  return useContext(EditorColumnSlot)?.prefillInNewChat ?? outsideApp
}

export function useEditorTarget(active: boolean): EditorTarget {
  return useSelector(editorRequestStore, (request) => (active ? editorTargetOf(request) : 'none'))
}

export function readEditorRequest(): EditorAgentRequest | undefined {
  return editorRequestStore.getSnapshot() ?? undefined
}

export function useRoomToEdit() {
  return useContext(EditorColumnSlot)?.roomToEdit ?? true
}

function outsideApp() {}

function scrollSlotToTop(node: HTMLSpanElement | null) {
  node?.parentElement?.scrollTo({ top: 0 })
}

export function EditorColumnSettings({ subject, children }: { subject: string; children: ReactNode }) {
  const slot = useContext(EditorColumnSlot)?.settings
  if (!slot) return null
  return createPortal(
    <>
      {children}
      <span key={subject} ref={scrollSlotToTop} className="hidden" aria-hidden="true" />
    </>,
    slot,
  )
}

export function EditorColumnComposer({ children }: { children: ReactNode }) {
  const slot = useContext(EditorColumnSlot)?.composer
  if (!slot) return null
  return createPortal(children, slot)
}
