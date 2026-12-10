import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state'
import {
  drawSelection,
  EditorView,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as placeholderText,
} from '@codemirror/view'
import { codeHighlightStyle } from '~/lib/code-editor-highlight'

export const NO_EXTENSIONS: Extension = []

export function codeEditorSubmitText(selection: string, doc: string): string {
  return selection.trim() ? selection : doc
}

interface CodeEditorViewHandle {
  reconfigureExtensions: (extensions: Extension) => void
  replaceDoc: (next: string) => void
  destroy: () => void
}

interface CodeEditorMountCallbacks {
  onDocChange: (next: string) => void
  onSelectionChange: (selected: string) => void
  onSubmit: (text: string) => void
}

export interface CodeEditorMountOptions {
  parent: HTMLDivElement
  doc: string
  theme: Extension
  extensions: Extension
  placeholder: string | undefined
  ariaLabel: string | undefined
  callbacks: CodeEditorMountCallbacks
}

export type MountCodeEditorView = (options: CodeEditorMountOptions) => CodeEditorViewHandle

function mountCodeMirrorView({
  parent,
  doc,
  theme,
  extensions,
  placeholder,
  ariaLabel,
  callbacks,
}: CodeEditorMountOptions): CodeEditorViewHandle {
  const language = new Compartment()
  const selected = (state: EditorState) => state.sliceDoc(state.selection.main.from, state.selection.main.to)
  const editor = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        Prec.highest(
          keymap.of([
            {
              key: 'Mod-Enter',
              run: ({ state }) => {
                callbacks.onSubmit(codeEditorSubmitText(selected(state), state.doc.toString()))
                return true
              },
            },
          ]),
        ),
        lineNumbers(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        autocompletion({ icons: true }),
        highlightSelectionMatches(),
        search(),
        EditorView.lineWrapping,
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...completionKeymap,
          indentWithTab,
        ]),
        theme,
        syntaxHighlighting(codeHighlightStyle),
        placeholder ? placeholderText(placeholder) : [],
        ariaLabel ? EditorView.contentAttributes.of({ 'aria-label': ariaLabel }) : [],
        language.of(extensions),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) callbacks.onDocChange(update.state.doc.toString())
          if (update.docChanged || !update.startState.selection.eq(update.state.selection)) {
            const before = selected(update.startState)
            const after = selected(update.state)
            if (before !== after) callbacks.onSelectionChange(after)
          }
        }),
      ],
    }),
  })
  return {
    reconfigureExtensions: (next) => editor.dispatch({ effects: language.reconfigure(next) }),
    replaceDoc: (next) =>
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: next } }),
    destroy: () => editor.destroy(),
  }
}

export interface CodeEditorSyncOptions {
  value: string
  extensions: Extension
  onChange: (value: string) => void
  onSubmit: ((text: string) => void) | undefined
  onSelectionChange: ((text: string) => void) | undefined
}

export interface CodeEditorInitialOptions extends CodeEditorSyncOptions {
  theme: Extension
  placeholder: string | undefined
  ariaLabel: string | undefined
}

export function createCodeEditorController(
  initial: CodeEditorInitialOptions,
  mountView: MountCodeEditorView = mountCodeMirrorView,
) {
  const latest: CodeEditorSyncOptions = {
    value: initial.value,
    extensions: initial.extensions,
    onChange: initial.onChange,
    onSubmit: initial.onSubmit,
    onSelectionChange: initial.onSelectionChange,
  }
  let view: CodeEditorViewHandle | null = null

  function mount(parent: HTMLDivElement | null) {
    if (!parent) return
    const handle = mountView({
      parent,
      doc: latest.value,
      theme: initial.theme,
      extensions: latest.extensions,
      placeholder: initial.placeholder,
      ariaLabel: initial.ariaLabel,
      callbacks: {
        onDocChange: (next) => {
          latest.value = next
          latest.onChange(next)
        },
        onSelectionChange: (next) => {
          latest.onSelectionChange?.(next)
        },
        onSubmit: (text) => {
          latest.onSubmit?.(text)
        },
      },
    })
    view = handle
    return () => {
      handle.destroy()
      if (view === handle) view = null
    }
  }

  function sync(next: CodeEditorSyncOptions) {
    latest.onChange = next.onChange
    latest.onSubmit = next.onSubmit
    latest.onSelectionChange = next.onSelectionChange
    if (next.extensions !== latest.extensions) {
      latest.extensions = next.extensions
      view?.reconfigureExtensions(next.extensions)
    }
    if (next.value !== latest.value) {
      latest.value = next.value
      view?.replaceDoc(next.value)
    }
  }

  return { mount, sync }
}
