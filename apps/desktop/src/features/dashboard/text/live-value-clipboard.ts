import { DOMSerializer, type Node, type Schema, type Slice } from '@tiptap/pm/model'
import { LIVE_VALUE_NODE } from '~/features/dashboard/text/live-value-node'

const BLOCK_SEPARATOR = '\n\n'

export function liveValueClipboard(schema: Schema, show: (source: string) => string) {
  const sourceOf = (node: Node) => String(node.attrs.source)
  const base = DOMSerializer.fromSchema(schema)
  return {
    clipboardTextSerializer: (slice: Slice) =>
      slice.content.textBetween(0, slice.content.size, BLOCK_SEPARATOR, (leaf) =>
        leaf.type.name === LIVE_VALUE_NODE ? show(sourceOf(leaf)) : (leaf.type.spec.leafText?.(leaf) ?? ''),
      ),
    clipboardSerializer: new DOMSerializer(
      {
        ...base.nodes,
        [LIVE_VALUE_NODE]: (node) => ['span', { 'data-source': sourceOf(node) }, show(sourceOf(node))],
      },
      base.marks,
    ),
  }
}
