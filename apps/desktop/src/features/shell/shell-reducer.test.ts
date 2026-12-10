import { expect, test } from 'bun:test'
import {
  agentPanelState,
  chatCovered,
  columnHeldBy,
  columnOpen,
  displayedSettingsSection,
  editorTabShown,
  initialShell,
  openedForEdit,
  shellReducer,
  type ShellEvent,
  type ShellState,
} from '~/features/shell/shell-reducer'

function after(...events: ShellEvent[]) {
  return events.reduce(shellReducer, initialShell)
}

function states(...events: ShellEvent[]): ShellState[] {
  return events.map((_, index) => after(...events.slice(0, index + 1)))
}

const editing: ShellEvent = { type: 'editor-opened', editorId: 'sales', preview: false }

test('the floating agent starts closed, toggles between open and minimized, and closes explicitly', () => {
  expect(agentPanelState(after())).toBe('closed')
  expect(columnOpen(after())).toBe(false)

  const opened = after({ type: 'column-toggled' })
  expect(agentPanelState(opened)).toBe('open')
  expect(columnOpen(opened)).toBe(true)

  const toggledOff = after({ type: 'column-toggled' }, { type: 'column-toggled' })
  expect(agentPanelState(toggledOff)).toBe('minimized')
  expect(columnOpen(toggledOff)).toBe(false)

  const minimized = after({ type: 'column-toggled' }, { type: 'agent-minimized' })
  expect(agentPanelState(minimized)).toBe('minimized')
  expect(columnOpen(minimized)).toBe(false)

  const restored = after({ type: 'column-toggled' }, { type: 'agent-minimized' }, { type: 'column-toggled' })
  expect(agentPanelState(restored)).toBe('open')
  expect(columnOpen(restored)).toBe(true)

  const closed = after({ type: 'column-toggled' }, { type: 'agent-closed' })
  expect(agentPanelState(closed)).toBe('closed')
  expect(columnOpen(closed)).toBe(false)
})

test("a view that edits opens the docked column on its Settings tab and restores the agent's floating state when done", () => {
  const edited = after({ type: 'column-toggled' }, editing)
  expect(columnOpen(edited)).toBe(true)
  expect(editorTabShown(edited, false)).toBe('settings')
  expect(openedForEdit(edited)).toBe(true)

  const done = after({ type: 'column-toggled' }, editing, { type: 'editor-closed' })
  expect(agentPanelState(done)).toBe('open')
  expect(columnOpen(done)).toBe(true)
  expect(openedForEdit(done)).toBe(false)
  expect(editorTabShown(done, false)).toBeUndefined()
})

test('minimizing or closing the floating agent while editing leaves the floating state untouched', () => {
  const edited = after(
    { type: 'column-toggled' },
    editing,
    { type: 'agent-minimized' },
    { type: 'agent-closed' },
  )
  expect(agentPanelState(edited)).toBe('open')
})

test("the toggle while a view edits opens and closes the editor's column and leaves the agent's as it was", () => {
  const hidden = after({ type: 'column-toggled' }, editing, { type: 'column-toggled' })
  expect(columnOpen(hidden)).toBe(false)
  expect(
    columnOpen(
      after({ type: 'column-toggled' }, editing, { type: 'column-toggled' }, { type: 'editor-closed' }),
    ),
  ).toBe(true)
})

test('a preview closes the column and its end opens it again', () => {
  expect(columnOpen(after(editing, { type: 'preview-started' }))).toBe(false)
  expect(columnOpen(after(editing, { type: 'preview-started' }, { type: 'preview-ended' }))).toBe(true)
})

test('an editor that comes back in its preview, after the window was too narrow to edit, starts with the column closed', () => {
  const back = after(
    editing,
    { type: 'editor-closed' },
    { type: 'editor-opened', editorId: 'sales', preview: true },
  )
  expect(columnOpen(back)).toBe(false)
  expect(editorTabShown(back, false)).toBe('settings')
})

test('picking a tab neither opens nor closes the column, in a preview too', () => {
  const previewed = after(
    editing,
    { type: 'preview-started' },
    { type: 'column-toggled' },
    { type: 'tab-picked', tab: 'agent' },
  )
  expect(columnOpen(previewed)).toBe(true)
  expect(editorTabShown(previewed, false)).toBe('agent')
})

test('the agent asked from the editor shows its Agent tab and opens the column, even one its toggle closed', () => {
  for (const shown of ['settings', 'agent'] as const) {
    const asked = after(
      editing,
      { type: 'tab-picked', tab: shown },
      { type: 'column-toggled' },
      { type: 'agent-called-from-editor' },
    )
    expect(columnOpen(asked)).toBe(true)
    expect(editorTabShown(asked, false)).toBe('agent')
  }
})

test("the agent asked from outside the editor opens the floating agent, and leaves an editor's column as it is", () => {
  expect(columnOpen(after({ type: 'agent-called' }))).toBe(true)
  const whileEditing = after(editing, { type: 'column-toggled' }, { type: 'agent-called' })
  expect(columnOpen(whileEditing)).toBe(false)
  expect(columnOpen(shellReducer(whileEditing, { type: 'editor-closed' }))).toBe(true)
})

test('a draft started over shows the Settings tab with the column open, out of a preview', () => {
  const again = after(
    editing,
    { type: 'tab-picked', tab: 'agent' },
    { type: 'preview-started' },
    { type: 'draft-started-over', editorId: 'sales' },
  )
  expect(columnOpen(again)).toBe(true)
  expect(editorTabShown(again, false)).toBe('settings')
})

test("a draft started over from an earlier editor's toast leaves the current editor's column as it is", () => {
  const other = after(
    { type: 'editor-opened', editorId: 'earlier', preview: false },
    { type: 'editor-closed' },
    editing,
    { type: 'tab-picked', tab: 'agent' },
    { type: 'preview-started' },
    { type: 'draft-started-over', editorId: 'earlier' },
  )
  expect(columnOpen(other)).toBe(false)
  expect(editorTabShown(other, false)).toBe('agent')
})

test("the chat is covered while the editor's Settings tab has the column, and at no other time", () => {
  expect(chatCovered(after(), false)).toBe(false)
  expect(chatCovered(after(editing), false)).toBe(true)
  expect(chatCovered(after(editing, { type: 'tab-picked', tab: 'agent' }), false)).toBe(false)
  expect(chatCovered(after(editing, { type: 'editor-closed' }), false)).toBe(false)
})

test('a preview that starts and ends while the Settings tab stays never shows the chat for a moment', () => {
  const each = states(editing, { type: 'preview-started' }, { type: 'preview-ended' })
  expect(each.map((state) => chatCovered(state, false))).toEqual([true, true, true])
})

test('on the Agent page the editor shows no tab and covers no chat, in the same state that still holds its claim', () => {
  const settings = after(editing)
  expect(editorTabShown(settings, true)).toBeUndefined()
  expect(chatCovered(settings, true)).toBe(false)
})

test('the chat is covered exactly when the Settings tab shows, in every state a sequence passes through', () => {
  const each = states(
    editing,
    { type: 'tab-picked', tab: 'agent' },
    { type: 'tab-picked', tab: 'settings' },
    { type: 'preview-started' },
    { type: 'agent-called-from-editor' },
    { type: 'draft-started-over', editorId: 'sales' },
    { type: 'editor-closed' },
  )
  for (const state of each) {
    for (const onAgentPage of [false, true]) {
      expect(chatCovered(state, onAgentPage)).toBe(editorTabShown(state, onAgentPage) === 'settings')
    }
  }
})

test('⌘K opens the search and closes it again, and the sidebar only opens it', () => {
  expect(after({ type: 'search-shortcut-pressed' }).searchOpen).toBe(true)
  expect(after({ type: 'search-shortcut-pressed' }, { type: 'search-shortcut-pressed' }).searchOpen).toBe(
    false,
  )
  expect(after({ type: 'search-opened' }, { type: 'search-opened' }).searchOpen).toBe(true)
  expect(after({ type: 'search-opened' }, { type: 'search-closed' }).searchOpen).toBe(false)
})

test('⌘, opens the Settings on General, from another section too', () => {
  expect(after({ type: 'settings-shortcut-pressed' }).settingsSection).toBe('general')
  const fromAgent = after(
    { type: 'settings-opened', section: 'agent' },
    { type: 'settings-shortcut-pressed' },
  )
  expect(fromAgent.settingsSection).toBe('general')
})

test('the Settings show the section picked until they are closed and keep displaying it during close exit', () => {
  const picked = after(
    { type: 'settings-opened', section: 'general' },
    { type: 'settings-section-picked', section: 'engine' },
  )
  expect(picked.settingsSection).toBe('engine')
  const closed = shellReducer(picked, { type: 'settings-closed' })
  expect(closed.settingsSection).toBeUndefined()
  expect(displayedSettingsSection(closed)).toBe('engine')
})

test('the column is held by the editor that claimed it last, and by none once it closes', () => {
  expect(columnHeldBy(after(), 'sales')).toBe(false)
  expect(columnHeldBy(after(editing), 'sales')).toBe(true)
  expect(columnHeldBy(after(editing), 'marketing')).toBe(false)
  expect(columnHeldBy(after(editing, { type: 'editor-closed' }), 'sales')).toBe(false)
})

test('the shortcuts leave the column as it is', () => {
  const state = after(editing, { type: 'search-shortcut-pressed' }, { type: 'settings-shortcut-pressed' })
  expect(columnOpen(state)).toBe(true)
  expect(editorTabShown(state, false)).toBe('settings')
})

test('nothing of the shell outlives the workspace, so the next user in the window starts cleanly', () => {
  const closed = after(
    { type: 'column-toggled' },
    editing,
    { type: 'search-opened' },
    { type: 'settings-opened', section: 'members' },
    { type: 'workspace-closed' },
  )
  expect(closed).toEqual(initialShell)
})
