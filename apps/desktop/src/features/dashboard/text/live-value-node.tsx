import { Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react'
import { LiveValueChipContent, useLiveValueChip } from '~/features/dashboard/text/live-value-chip'
import { LIVE_VALUE_NODE } from '~/features/dashboard/text/live-value-context'

export { LIVE_VALUE_NODE }

const EDITING = '.ProseMirror-focused'

const isEditing = (target: EventTarget | null) =>
  target instanceof Element && target.closest(EDITING) !== null

function LiveValueView({ node, editor }: ReactNodeViewProps) {
  const { shown, className, handleMouseDown } = useLiveValueChip(String(node.attrs.source), editor.isFocused)
  return (
    <NodeViewWrapper
      as="span"
      data-slot="live-value"
      data-live-value={shown.look}
      className={className}
      onMouseDown={handleMouseDown}
    >
      <LiveValueChipContent shown={shown} />
    </NodeViewWrapper>
  )
}

export const LiveValueNode = Node.create({
  name: LIVE_VALUE_NODE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ source: { default: '' } }),
  parseHTML: () => [
    { tag: 'span[data-source]', getAttrs: (element) => ({ source: element.dataset.source }) },
  ],
  renderHTML: ({ node }) => ['span', { 'data-source': node.attrs.source }, String(node.attrs.source)],
  addNodeView: () =>
    ReactNodeViewRenderer(LiveValueView, {
      as: 'span',
      stopEvent: ({ event }) => event.type === 'mousedown' && !isEditing(event.target),
    }),
})
