import { BUILT_IN_THEMES } from '@etlo/theme'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { queryKeys } from '~/lib/query-keys'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { dispatchThemeEditor } = await import('~/features/theme-editor/theme-editor')
const { ThemeEditorPanel } = await import('~/features/theme-editor/theme-editor-panel')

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
  dispatchThemeEditor({ type: 'cancelled' })
})

test('picking "Same as the interface" for Heading font clears it instead of saving the label literally', async () => {
  const baseTheme = BUILT_IN_THEMES[0]!
  dispatchThemeEditor({
    type: 'edit-asked',
    theme: {
      ...baseTheme,
      id: 'custom-test',
      name: 'Custom Test',
      fonts: { ...baseTheme.fonts, heading: 'Inter' },
    },
    appearance: 'light',
    drawn: { light: baseTheme.id, dark: baseTheme.id },
    existing: { themes: BUILT_IN_THEMES, folders: [] },
  })

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ThemeEditorPanel />
      </QueryClientProvider>,
    )
  })

  const headingInput = container.querySelector<HTMLInputElement>('input[aria-label="Heading font"]')
  expect(headingInput).not.toBeNull()
  expect(headingInput?.value).toBe('Inter')

  await act(async () => {
    headingInput?.focus()
    await Promise.resolve()
  })

  const stockOption = [...document.querySelectorAll<HTMLElement>('[data-slot="autocomplete-item"]')].find(
    (el) => el.textContent?.trim() === 'Same as the interface',
  )
  expect(stockOption).toBeDefined()

  await act(async () => {
    stockOption?.click()
    await Promise.resolve()
  })

  expect(headingInput?.value).toBe('')
})

test('picking a named font when Heading font previously matched the stock label keeps the picked font', async () => {
  const baseTheme = BUILT_IN_THEMES[0]!
  dispatchThemeEditor({
    type: 'edit-asked',
    theme: {
      ...baseTheme,
      id: 'custom-test-2',
      name: 'Custom Test 2',
      fonts: { ...baseTheme.fonts, heading: 'Same as the interface' },
    },
    appearance: 'light',
    drawn: { light: baseTheme.id, dark: baseTheme.id },
    existing: { themes: BUILT_IN_THEMES, folders: [] },
  })

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  queryClient.setQueryData(queryKeys.installedFonts, ['Same as the interface'])
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ThemeEditorPanel />
      </QueryClientProvider>,
    )
  })

  const headingInput = container.querySelector<HTMLInputElement>('input[aria-label="Heading font"]')
  expect(headingInput?.value).toBe('Same as the interface')

  await act(async () => {
    headingInput?.focus()
    await Promise.resolve()
  })

  const interOption = [...document.querySelectorAll<HTMLElement>('[data-slot="autocomplete-item"]')].find(
    (el) => el.textContent?.trim() === 'Inter',
  )
  expect(interOption).toBeDefined()

  await act(async () => {
    interOption?.click()
    await Promise.resolve()
  })

  expect(headingInput?.value).toBe('Inter')
})
