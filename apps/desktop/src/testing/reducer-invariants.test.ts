import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES } from '@etlo/theme'
import { initialChatThreads } from '~/features/chat/chat-threads-reducer'
import { initialDashboardEditor } from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import { startDraft } from '~/features/dashboard-editor/draft/draft'
import { startOfTabs } from '~/features/shell/tabs-reducer'
import { CLOSED, themeEditorReducer } from '~/features/theme-editor/theme-editor-reducer'
import {
  assertChatThreadsInvariants,
  assertDashboardEditorInvariants,
  assertTabsInvariants,
  assertThemeEditorInvariants,
} from './reducer-invariants'

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!

describe('assertTabsInvariants', () => {
  test('rejects dangling activeId, duplicate ids, and unpinned tabs before pinned tabs', () => {
    const valid = startOfTabs({ kind: 'chat' })
    expect(() => assertTabsInvariants(valid)).not.toThrow()

    expect(() => assertTabsInvariants({ ...valid, activeId: 'tab-999' })).toThrow('activeId "tab-999"')
    expect(() => assertTabsInvariants({ ...valid, tabs: [valid.tabs[0]!, valid.tabs[0]!] })).toThrow(
      'duplicate tab id "tab-1"',
    )
    expect(() =>
      assertTabsInvariants({
        ...valid,
        tabs: [valid.tabs[0]!, { ...valid.tabs[0]!, id: 'tab-2', pinned: true }],
        nextId: 3,
      }),
    ).toThrow('pinned tab "tab-2" appears after an unpinned tab')
  })
})

describe('assertChatThreadsInvariants', () => {
  test('rejects queued prompts targeting an existing stored thread', () => {
    expect(() => assertChatThreadsInvariants(initialChatThreads)).not.toThrow()
    expect(() =>
      assertChatThreadsInvariants({
        selection: { kind: 'thread', id: 'thread-7' },
        draft: '',
        waiting: { prompts: [{ text: 'Stale prompt' }], focus: false },
      }),
    ).toThrow('waiting prompts cannot target stored thread "thread-7"')
  })
})

describe('assertDashboardEditorInvariants', () => {
  test('rejects dangling block selection and mutually exclusive leaving/startingOver', () => {
    const stack = startDraft({
      id: 'sales',
      title: 'Sales',
      blocks: [{ id: 'won', type: 'kpi', title: 'Won', sql: 'select 1 as value' }],
      filters: [],
    })
    expect(() =>
      assertDashboardEditorInvariants({
        ...initialDashboardEditor,
        stack,
        selection: { kind: 'block', id: 'missing' },
      }),
    ).toThrow('selected block "missing" does not exist in current draft')

    expect(() =>
      assertDashboardEditorInvariants({
        ...initialDashboardEditor,
        leaving: true,
        startingOver: true,
      }),
    ).toThrow('cannot be leaving and startingOver simultaneously')
  })
})

describe('assertThemeEditorInvariants', () => {
  test('rejects missing active variant, out-of-order gradient stops, and orphaned saving images', () => {
    const editing = themeEditorReducer(CLOSED, {
      type: 'edit-asked',
      theme: CLAY,
      appearance: 'light',
      drawn: { light: 'clay', dark: 'clay' },
      existing: { themes: BUILT_IN_THEMES, folders: [] },
    })
    if (editing.status !== 'editing') throw new Error('expected editing state')

    expect(() =>
      assertThemeEditorInvariants({
        status: 'editing',
        drafting: { ...editing.drafting, draft: { ...editing.drafting.draft, light: undefined } },
      }),
    ).toThrow('active variant "light" is missing')

    const badGradient = {
      ...editing.drafting.draft,
      light: {
        ...editing.drafting.draft.light!,
        backdrop: {
          blur: 0,
          tint: 75,
          gradient: {
            angle: 90,
            stops: [
              { color: '#ffffff', at: 80 },
              { color: '#000000', at: 20 },
            ],
          },
        },
      },
    }
    expect(() =>
      assertThemeEditorInvariants({
        status: 'editing',
        drafting: { ...editing.drafting, draft: badGradient },
      }),
    ).toThrow('gradient stops out of order')

    const saving = themeEditorReducer(editing, { type: 'save-asked' })
    if (saving.status !== 'saving') throw new Error('expected saving state')
    expect(() =>
      assertThemeEditorInvariants({
        ...saving,
        images: { 'orphaned.jpg': new Uint8Array([1, 2, 3]) },
      }),
    ).toThrow('orphaned image "orphaned.jpg"')
  })
})
