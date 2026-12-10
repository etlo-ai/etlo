import type { AgentPanelState } from '~/features/shell/shell-reducer'
import { observeResize } from '~/lib/browser'
import { createStore } from '~/lib/store'

type ObserveElementResize = (target: Element, onResize: () => void) => () => void

export function createThreadSwitcherStore() {
  return createStore(false, (_read, publish) => ({
    setOpen: (open: boolean) => publish(open),
    pick: (id: string, activeId: string | undefined, onOpen: (id: string) => void) => {
      publish(false)
      if (id !== activeId) onOpen(id)
    },
  }))
}

export function createFloatingMotion() {
  let armed = false
  return {
    attach: (floating: boolean, floatingState: AgentPanelState | undefined) => (node: HTMLElement | null) => {
      if (!node) return
      if (!floating) armed = false
      else if (floatingState === 'open') armed = true
      if (armed) node.dataset.floatingMotion = ''
      else delete node.dataset.floatingMotion
    },
  }
}

export function createComposerHeight(observe: ObserveElementResize = observeResize) {
  let pane: HTMLElement | null = null
  let composer: HTMLElement | null = null
  const sync = () => {
    if (!pane) return
    const height = composer ? composer.getBoundingClientRect().height : 0
    pane.style.setProperty('--composer-height', `${height}px`)
  }
  return {
    attachPane: (element: HTMLElement | null) => {
      pane = element
      if (element) sync()
    },
    attachComposer: (element: HTMLElement | null) => {
      composer = element
      if (!element) {
        sync()
        return undefined
      }
      sync()
      return observe(element, sync)
    },
  }
}
