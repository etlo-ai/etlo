import { useEffect, useInsertionEffect, useRef } from 'react'
import { useTabActive } from '~/lib/tab-active'

export type KeyScope = 'overlay' | 'editor' | 'view' | 'workspace'

const SCOPE_ORDER: readonly KeyScope[] = ['overlay', 'editor', 'view', 'workspace']

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]'

const OPEN_POPUP_SELECTOR =
  '[role="dialog"]:not([data-closed]), [role="alertdialog"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"]:not([data-closed]), [data-slot="popover-content"]:not([data-closed])'

interface KeyContext {
  typing: boolean
  popupOpen: boolean
}

export type KeyHandler = (event: KeyboardEvent, context: KeyContext) => boolean

interface KeyBinding {
  scope: KeyScope
  onKeyDown: KeyHandler
}

export interface KeyTarget {
  addEventListener: Window['addEventListener']
  removeEventListener: Window['removeEventListener']
}

export interface KeyDocument {
  querySelector: (selectors: string) => Element | null
}

export interface Keymap {
  bind: (binding: KeyBinding) => () => void
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    target instanceof HTMLElement &&
    (target.isContentEditable || target.closest(EDITABLE_SELECTOR) !== null)
  )
}

function hasOpenPopup(doc: KeyDocument | undefined): boolean {
  return doc !== undefined && doc.querySelector(OPEN_POPUP_SELECTOR) !== null
}

function defaultTarget(): KeyTarget | undefined {
  return typeof window === 'undefined' ? undefined : window
}

function defaultDocument(): KeyDocument | undefined {
  return typeof document === 'undefined' ? undefined : document
}

export function createKeymap(
  target: KeyTarget | undefined = defaultTarget(),
  doc: KeyDocument | undefined = defaultDocument(),
): Keymap {
  let bindings: readonly KeyBinding[] = []
  const popupSeenOnCapture = new WeakSet<KeyboardEvent>()

  // UI SDK: a popup closes on Escape before the event bubbles to window, so capture records whether one was open.
  function onCapture(event: KeyboardEvent) {
    if (hasOpenPopup(doc)) popupSeenOnCapture.add(event)
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return
    const context: KeyContext = {
      typing: isEditableTarget(event.target),
      popupOpen: hasOpenPopup(doc) || popupSeenOnCapture.has(event),
    }
    const newestFirst = [...bindings].reverse()
    for (const scope of SCOPE_ORDER) {
      for (const binding of newestFirst) {
        if (binding.scope !== scope) continue
        if (binding.onKeyDown(event, context)) {
          event.preventDefault()
          return
        }
      }
    }
  }

  function attach() {
    if (!target) return
    target.addEventListener('keydown', onCapture, true)
    target.addEventListener('keydown', onKeyDown)
  }

  function detach() {
    if (!target) return
    target.removeEventListener('keydown', onCapture, true)
    target.removeEventListener('keydown', onKeyDown)
  }

  return {
    bind(binding) {
      const wasEmpty = bindings.length === 0
      bindings = [...bindings, binding]
      if (wasEmpty) attach()
      let active = true
      return () => {
        if (!active) return
        active = false
        bindings = bindings.filter((candidate) => candidate !== binding)
        if (bindings.length === 0) detach()
      }
    },
  }
}

const appKeymap = createKeymap()

export function useKeymap(scope: KeyScope, onKeyDown: KeyHandler, active = true) {
  const tabActive = useTabActive()
  const latest = useRef(onKeyDown)
  useInsertionEffect(() => {
    latest.current = onKeyDown
  })
  useEffect(() => {
    if (!active || !tabActive) return
    return appKeymap.bind({
      scope,
      onKeyDown: (event, context) => latest.current(event, context),
    })
  }, [scope, active, tabActive])
}
