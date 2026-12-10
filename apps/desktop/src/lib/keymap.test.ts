import { describe, expect, test } from 'bun:test'
import { createKeymap, type KeyDocument, type KeyTarget } from '~/lib/keymap'

function keyEvent(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return Object.assign(new Event('keydown', { cancelable: true }), {
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...init,
  }) as unknown as KeyboardEvent
}

function fakeHost(initialPopup = false) {
  let popup = initialPopup
  const target = new EventTarget()
  let addCount = 0
  let removeCount = 0
  const keyTarget: KeyTarget = {
    addEventListener: ((...args: Parameters<Window['addEventListener']>) => {
      addCount += 1
      target.addEventListener(...(args as Parameters<EventTarget['addEventListener']>))
    }) as Window['addEventListener'],
    removeEventListener: ((...args: Parameters<Window['removeEventListener']>) => {
      removeCount += 1
      target.removeEventListener(...(args as Parameters<EventTarget['removeEventListener']>))
    }) as Window['removeEventListener'],
  }
  const doc: KeyDocument = {
    querySelector: () => (popup ? ({} as Element) : null),
  }
  return {
    target,
    keyTarget,
    doc,
    setPopup: (open: boolean) => {
      popup = open
    },
    counts: () => ({ addCount, removeCount }),
    press: (key: string, init: KeyboardEventInit = {}) => {
      const event = keyEvent(key, init)
      target.dispatchEvent(event)
      return event
    },
  }
}

describe('createKeymap', () => {
  test('walks scopes from overlay to workspace and newest binding first within a scope', () => {
    const host = fakeHost()
    const keymap = createKeymap(host.keyTarget, host.doc)
    const calls: string[] = []

    const unbindWorkspace = keymap.bind({
      scope: 'workspace',
      onKeyDown: () => {
        calls.push('workspace')
        return false
      },
    })
    const unbindView1 = keymap.bind({
      scope: 'view',
      onKeyDown: () => {
        calls.push('view-1')
        return false
      },
    })
    const unbindView2 = keymap.bind({
      scope: 'view',
      onKeyDown: () => {
        calls.push('view-2')
        return true
      },
    })
    const unbindOverlay = keymap.bind({
      scope: 'overlay',
      onKeyDown: () => {
        calls.push('overlay')
        return false
      },
    })

    const event = host.press('Escape')

    expect(calls).toEqual(['overlay', 'view-2'])
    expect(event.defaultPrevented).toBe(true)

    unbindOverlay()
    unbindView2()
    unbindView1()
    unbindWorkspace()
  })

  test('attaches once when the first binding registers and detaches when the last unbinds', () => {
    const host = fakeHost()
    const keymap = createKeymap(host.keyTarget, host.doc)

    const unbindA = keymap.bind({ scope: 'view', onKeyDown: () => false })
    const unbindB = keymap.bind({ scope: 'workspace', onKeyDown: () => false })
    expect(host.counts()).toEqual({ addCount: 2, removeCount: 0 })

    unbindA()
    expect(host.counts()).toEqual({ addCount: 2, removeCount: 0 })

    unbindB()
    expect(host.counts()).toEqual({ addCount: 2, removeCount: 2 })
    unbindB()
    expect(host.counts()).toEqual({ addCount: 2, removeCount: 2 })
  })

  test('ignores events already prevented or composing', () => {
    const host = fakeHost()
    const keymap = createKeymap(host.keyTarget, host.doc)
    let called = 0

    const unbind = keymap.bind({
      scope: 'workspace',
      onKeyDown: () => {
        called += 1
        return true
      },
    })

    const prevented = keyEvent('k')
    prevented.preventDefault()
    host.target.dispatchEvent(prevented)

    const composing = keyEvent('k', { isComposing: true })
    host.target.dispatchEvent(composing)

    expect(called).toBe(0)
    unbind()
  })

  test('reports popupOpen when a popup was open on capture even if it closes before bubble', () => {
    const host = fakeHost(true)
    const keymap = createKeymap(host.keyTarget, host.doc)
    let seenPopup: boolean | undefined

    const unbind = keymap.bind({
      scope: 'view',
      onKeyDown: (_event, context) => {
        seenPopup = context.popupOpen
        return false
      },
    })

    host.target.addEventListener(
      'keydown',
      () => {
        host.setPopup(false)
      },
      true,
    )

    host.press('Escape')

    expect(seenPopup).toBe(true)
    unbind()
  })
})
