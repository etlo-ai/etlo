import { createStore } from '~/lib/store'
import { formatValue } from '~/lib/format'

export const MAX_PROJECT_CONTEXT_BYTES = 8 * 1024

export type ProjectContextEditorState =
  | { mode: 'viewing' }
  | { mode: 'editing'; markdown: string; initial: string }

const UTF8_ENCODER = new TextEncoder()

export function utf8ByteLength(text: string) {
  return UTF8_ENCODER.encode(text).length
}

export function isOverProjectContextLimit(text: string) {
  return utf8ByteLength(text) > MAX_PROJECT_CONTEXT_BYTES
}

export function formatContextBytes(bytes: number) {
  return `${formatValue(bytes)} / ${formatValue(MAX_PROJECT_CONTEXT_BYTES)} bytes`
}

export function canSaveProjectContext(state: ProjectContextEditorState, isPending: boolean) {
  if (state.mode !== 'editing' || isPending) return false
  if (state.markdown === state.initial) return false
  return !isOverProjectContextLimit(state.markdown)
}

export function savedProjectContextToastTitle(kind: 'present' | 'missing' | 'problem') {
  return kind === 'present' ? 'Saved project context' : 'Cleared project context'
}

export function isLongProjectContext(markdown: string) {
  return markdown.length > 260 || markdown.split('\n').length > 5
}

export function createContextPreviewStore() {
  return createStore(false, (read, publish) => ({
    toggle: () => publish(!read()),
    expand: () => publish(true),
  }))
}

export function createProjectContextEditor() {
  return createStore({ mode: 'viewing' } as ProjectContextEditorState, (read, publish) => ({
    beginEdit: (currentMarkdown: string) => {
      publish({ mode: 'editing', markdown: currentMarkdown, initial: currentMarkdown })
    },
    change: (markdown: string) => {
      const current = read()
      if (current.mode !== 'editing') return
      publish({ ...current, markdown })
    },
    cancel: () => publish({ mode: 'viewing' }),
    finishSave: () => publish({ mode: 'viewing' }),
  }))
}
