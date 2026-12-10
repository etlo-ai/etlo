import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { Dialog, DialogContent, DialogTitle } = await import('~/components/ui/dialog')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function openDialogWithoutScrim() {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  const opens: boolean[] = []
  act(() => {
    root.render(
      <Dialog defaultOpen onOpenChange={(open) => opens.push(open)}>
        <DialogContent scrim={false}>
          <DialogTitle>Search</DialogTitle>
        </DialogContent>
      </Dialog>,
    )
  })
  return opens
}

async function pressThePage() {
  await act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      document.body.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }))
    }
    await Promise.resolve()
  })
}

test('a dialog without a scrim draws no dim layer and still closes on a press outside it', async () => {
  const opens = openDialogWithoutScrim()
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect(document.querySelector('[data-slot="dialog-backdrop"]')).toBeNull()
  expect(opens).toEqual([])

  await pressThePage()

  expect(opens).toEqual([false])
})
