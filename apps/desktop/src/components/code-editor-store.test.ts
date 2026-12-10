import { expect, test } from 'bun:test'
import type { Extension } from '@codemirror/state'
import {
  codeEditorSubmitText,
  createCodeEditorController,
  NO_EXTENSIONS,
  type CodeEditorMountOptions,
} from '~/components/code-editor-store'

const fakeDiv = {} as HTMLDivElement

test('submits selected text when non-blank and full document otherwise', () => {
  expect(codeEditorSubmitText('SELECT 1', 'SELECT 1; SELECT 2')).toBe('SELECT 1')
  expect(codeEditorSubmitText('   \n\t  ', 'SELECT 1; SELECT 2')).toBe('SELECT 1; SELECT 2')
  expect(codeEditorSubmitText('', 'SELECT 1')).toBe('SELECT 1')
})

test('mounts editor view, syncs external value and extensions, and destroys on cleanup', () => {
  const mounts: CodeEditorMountOptions[] = []
  const replaced: string[] = []
  const reconfigured: Extension[] = []
  let destroyed = 0

  const controller = createCodeEditorController(
    {
      value: 'SELECT 1',
      theme: NO_EXTENSIONS,
      extensions: NO_EXTENSIONS,
      placeholder: 'Write SQL',
      ariaLabel: 'SQL editor',
      onChange: () => {},
      onSubmit: undefined,
      onSelectionChange: undefined,
    },
    (options) => {
      mounts.push(options)
      return {
        reconfigureExtensions: (next) => reconfigured.push(next),
        replaceDoc: (next) => replaced.push(next),
        destroy: () => {
          destroyed += 1
        },
      }
    },
  )

  expect(controller.mount(null)).toBeUndefined()
  const cleanup = controller.mount(fakeDiv)
  expect(mounts).toHaveLength(1)
  expect(mounts[0]?.doc).toBe('SELECT 1')
  expect(mounts[0]?.placeholder).toBe('Write SQL')
  expect(mounts[0]?.ariaLabel).toBe('SQL editor')

  controller.sync({
    value: 'SELECT 1',
    extensions: NO_EXTENSIONS,
    onChange: () => {},
    onSubmit: undefined,
    onSelectionChange: undefined,
  })
  expect(replaced).toEqual([])
  expect(reconfigured).toEqual([])

  const sqlExtensions: Extension = []
  controller.sync({
    value: 'SELECT 2',
    extensions: sqlExtensions,
    onChange: () => {},
    onSubmit: undefined,
    onSelectionChange: undefined,
  })
  expect(replaced).toEqual(['SELECT 2'])
  expect(reconfigured).toEqual([sqlExtensions])

  cleanup?.()
  expect(destroyed).toBe(1)

  controller.sync({
    value: 'SELECT 3',
    extensions: NO_EXTENSIONS,
    onChange: () => {},
    onSubmit: undefined,
    onSelectionChange: undefined,
  })
  expect(replaced).toEqual(['SELECT 2'])
})

test('user edits update latest value without re-dispatching replaceDoc and invoke latest callbacks', () => {
  let active: CodeEditorMountOptions | undefined
  const replaced: string[] = []
  const changes: string[] = []
  const submitted: string[] = []
  const selections: string[] = []

  const controller = createCodeEditorController(
    {
      value: 'initial',
      theme: NO_EXTENSIONS,
      extensions: NO_EXTENSIONS,
      placeholder: undefined,
      ariaLabel: undefined,
      onChange: (value) => changes.push(`v1:${value}`),
      onSubmit: (text) => submitted.push(`v1:${text}`),
      onSelectionChange: (text) => selections.push(`v1:${text}`),
    },
    (options) => {
      active = options
      return {
        reconfigureExtensions: () => {},
        replaceDoc: (next) => replaced.push(next),
        destroy: () => {},
      }
    },
  )

  controller.mount(fakeDiv)
  controller.sync({
    value: 'initial',
    extensions: NO_EXTENSIONS,
    onChange: (value) => changes.push(`v2:${value}`),
    onSubmit: (text) => submitted.push(`v2:${text}`),
    onSelectionChange: (text) => selections.push(`v2:${text}`),
  })

  active?.callbacks.onDocChange('edited')
  expect(changes).toEqual(['v2:edited'])

  controller.sync({
    value: 'edited',
    extensions: NO_EXTENSIONS,
    onChange: (value) => changes.push(`v2:${value}`),
    onSubmit: (text) => submitted.push(`v2:${text}`),
    onSelectionChange: (text) => selections.push(`v2:${text}`),
  })
  expect(replaced).toEqual([])

  active?.callbacks.onSelectionChange('edit')
  active?.callbacks.onSubmit('edit')
  expect(selections).toEqual(['v2:edit'])
  expect(submitted).toEqual(['v2:edit'])
})
