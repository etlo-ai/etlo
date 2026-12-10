import type { LintCase } from './lint-cases.ts'

export const cases: LintCase[] = [
  { rule: 'keymap-owner', code: "window.addEventListener('keydown', onKey)", says: '~/lib/keymap', hits: 1 },
  { rule: 'keymap-owner', code: "document.addEventListener('keyup', onKey)", hits: 1 },
  { rule: 'keymap-owner', code: "globalThis.addEventListener('keypress', onKey)", hits: 1 },
  { rule: 'keymap-owner', code: "window.document.addEventListener('keydown', onKey)", hits: 1 },
  { rule: 'keymap-owner', code: 'window.onkeydown = onKey', hits: 1 },
  { rule: 'keymap-owner', code: "window.addEventListener('mouseup', onMouseUp)", hits: 0 },
  { rule: 'keymap-owner', code: "frame.addEventListener('keydown', onKey, true)", hits: 0 },
]
