import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { Combobox, ComboboxContent, ComboboxInput, ComboboxItem, ComboboxList } =
  await import('~/components/ui/combobox')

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

test('clicking the chevron trigger on an unfocused openOnFocus combobox opens suggestions instead of closing immediately', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <Combobox openOnFocus>
        <ComboboxInput aria-label="Region" />
        <ComboboxContent>
          <ComboboxList>
            <ComboboxItem value="Europe/Berlin">Europe/Berlin</ComboboxItem>
            <ComboboxItem value="UTC">UTC</ComboboxItem>
          </ComboboxList>
        </ComboboxContent>
      </Combobox>,
    )
  })

  const input = container.querySelector<HTMLInputElement>('input[aria-label="Region"]')
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Show suggestions"]')
  expect(input).not.toBeNull()
  expect(trigger).not.toBeNull()
  expect(document.activeElement).not.toBe(input)

  await act(async () => {
    trigger?.click()
    await Promise.resolve()
  })

  expect(trigger?.getAttribute('aria-expanded')).toBe('true')
  expect(document.querySelector('[data-slot="autocomplete-content"]')).not.toBeNull()

  await act(async () => {
    trigger?.click()
    await Promise.resolve()
  })

  expect(trigger?.getAttribute('aria-expanded')).toBe('false')
})
