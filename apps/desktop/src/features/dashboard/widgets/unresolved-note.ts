import { insideBraces, withLiveValuesAs } from '@etlo/live-value'
import { blockTitleAsWritten } from '~/features/dashboard/blocks'
import type { BlockDef, UnresolvedLiveValue } from '~/lib/engine'

function titleRead(block: BlockDef) {
  return withLiveValuesAs(blockTitleAsWritten(block), {
    live: (live) => insideBraces(live.source),
    prose: (prose) => prose,
  })
}

function blockNote(block: BlockDef | undefined, liveValues: readonly string[]) {
  const title = block ? titleRead(block) : 'a text block'
  const count = liveValues.length === 1 ? '1 live value' : `${liveValues.length} live values`
  const verb = liveValues.length === 1 ? 'resolves' : 'resolve'
  return `${count} in ${title} no longer ${verb}: ${liveValues.join(', ')}`
}

export function unresolvedNote(blocks: readonly BlockDef[], unresolved: readonly UnresolvedLiveValue[]) {
  if (unresolved.length === 0) return undefined
  const byBlock = new Map<string, UnresolvedLiveValue[]>()
  for (const item of unresolved) byBlock.set(item.block, [...(byBlock.get(item.block) ?? []), item])
  return [...byBlock]
    .map(([id, items]) =>
      blockNote(
        blocks.find((block) => block.id === id),
        items.map((item) => item.liveValue),
      ),
    )
    .join('. ')
}
