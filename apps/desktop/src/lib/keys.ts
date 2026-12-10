const mac = navigator.userAgent.includes('Mac')

const KEY_NAMES: Record<string, string> = mac
  ? { Mod: '⌘', Shift: '⇧', Alt: '⌥', Backspace: '⌫' }
  : { Mod: 'Ctrl', Shift: 'Shift', Alt: 'Alt' }

export const shortcutKeys = (shortcut: string) => shortcut.split('-').map((key) => KEY_NAMES[key] ?? key)

export const shortcutText = (shortcut: string) => shortcutKeys(shortcut).join(' ')

export const shortcutLabel = (shortcut: string) => shortcutKeys(shortcut).join(mac ? '' : '+')
