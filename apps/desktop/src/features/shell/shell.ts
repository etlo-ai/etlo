import { initialShell, shellReducer, type ShellState } from '~/features/shell/shell-reducer'
import { createEffectStore, useSelector } from '~/lib/effect-store'

const store = createEffectStore(shellReducer, () => initialShell)

export const reportToShell = store.dispatch

export const shellSnapshot = store.getSnapshot

export function useShell<Slice extends boolean | string | undefined>(select: (state: ShellState) => Slice) {
  return useSelector(store, select)
}
