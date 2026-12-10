import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, type ReactElement } from 'react'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { LiveValueDashboardProvider } = await import('~/features/dashboard/text/live-value-context')
const { ReadOnlyTextBlock } = await import('~/features/dashboard/text/read-only-text-block')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function renderView(element: ReactElement) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <LiveValueDashboardProvider
        value={{ blocks: [], results: [], currency: 'USD', filters: [], slowReload: false }}
      >
        {element}
      </LiveValueDashboardProvider>,
    )
  })
  cleanups.push(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })
  return container
}

test('ReadOnlyTextBlock renders headings, lists, tables, code, links, live-values and upgrades on click', () => {
  let activated = 0
  const markdown = [
    '## Mix',
    'Net revenue is **strong** with [docs](#docs) and `{{raw}}` plus {{kpi_rev.value}}.',
    '- First item',
    '- [x] Done task',
    '| Col | Val |\n| --- | --- |\n| A | 1 |',
  ].join('\n\n')
  const container = renderView(
    <ReadOnlyTextBlock
      block={{ id: 't1', type: 'text', markdown, width: 'full' }}
      onActivate={() => {
        activated += 1
      }}
    />,
  )

  expect(container.querySelector('h2')?.textContent).toBe('Mix')
  expect(container.querySelector('strong')?.textContent).toBe('strong')
  expect(container.querySelector('code')?.textContent).toBe('{{raw}}')
  expect(container.querySelector('[data-slot="live-value"]')).not.toBeNull()
  expect(container.querySelector('ul[data-type="taskList"] input[type="checkbox"]')).not.toBeNull()
  expect(container.querySelectorAll('table td p')).toHaveLength(2)

  act(() => {
    container.querySelector('a')?.click()
  })
  expect(activated).toBe(0)

  act(() => {
    container.querySelector<HTMLElement>('[role="textbox"]')?.click()
  })
  expect(activated).toBe(1)
})

test('ReadOnlyTextBlock matches TipTap CommonMark escapes, flanking rules, nested marks, and viewer permissions', () => {
  const markdown = [
    'total\\_revenue\\_usd; price \\* qty; R&amp;D &lt; 5; \\[1\\]',
    'The snake_case_metric and order_id with price * qty * 2',
    '***both*** and **bold *italic* inside**',
    '- [ ] todo\n- plain\n- [x] done',
    '| A |\n| - |\n| x<br>y |',
  ].join('\n\n')
  const container = renderView(
    <ReadOnlyTextBlock block={{ id: 't2', type: 'text', markdown, width: 'full' }} />,
  )

  expect(container.querySelector('[role="textbox"]')).toBeNull()
  const paragraphs = [...container.querySelectorAll('p')].map((p) => p.textContent)
  expect(paragraphs[0]).toBe('total_revenue_usd; price * qty; R&D < 5; [1]')
  expect(paragraphs[1]).toBe('The snake_case_metric and order_id with price * qty * 2')
  expect(container.querySelectorAll('em')).toHaveLength(2)
  expect(container.querySelectorAll('strong')).toHaveLength(2)
  expect(container.querySelectorAll('ul[data-type="taskList"]')).toHaveLength(2)
  expect(container.querySelector('table td br')).not.toBeNull()
})
