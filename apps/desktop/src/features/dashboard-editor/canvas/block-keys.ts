const BLOCK_ACTIONS = ['duplicate', 'delete'] as const

export type BlockAction = (typeof BLOCK_ACTIONS)[number]

const BLOCK_KEYS: Record<BlockAction, readonly [shown: string, ...alsoBound: string[]]> = {
  duplicate: ['Mod-D'],
  delete: ['Backspace', 'Delete'],
}

interface KeyPress {
  key: string
  metaKey: boolean
  ctrlKey: boolean
}

export const blockShortcut = (action: BlockAction) => BLOCK_KEYS[action][0]

function presses(shortcut: string, event: KeyPress) {
  const keys = shortcut.split('-')
  const mod = keys.includes('Mod')
  return (event.metaKey || event.ctrlKey) === mod && event.key.toLowerCase() === keys.at(-1)?.toLowerCase()
}

export function blockAction(event: KeyPress): BlockAction | undefined {
  return BLOCK_ACTIONS.find((action) => BLOCK_KEYS[action].some((shortcut) => presses(shortcut, event)))
}
