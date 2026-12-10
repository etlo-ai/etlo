import { useLayoutEffect } from 'react'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { cn } from '~/lib/cn'
import {
  createCodeEditorController,
  NO_EXTENSIONS,
  type CodeEditorInitialOptions,
} from '~/components/code-editor-store'
import { useLocalStore } from '~/lib/effect-store'

const accent = (percent: number) => `color-mix(in oklch, var(--primary) ${percent}%, transparent)`

const FAINT_INK = 'color-mix(in oklab, var(--muted-foreground) 60%, transparent)'
const DIVIDER = 'color-mix(in oklab, var(--border) 60%, transparent)'
const POPUP_SHADOW = '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)'

const theme = EditorView.theme({
  '&': {
    flex: '1 1 auto',
    minHeight: '0',
    color: 'var(--code-foreground)',
    backgroundColor: 'transparent',
    fontSize: '0.75rem',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--font-code)',
    lineHeight: '1.625',
  },
  '.cm-content': { padding: '10px 0', caretColor: 'var(--primary)' },
  '.cm-line': { padding: '0 12px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)', borderLeftWidth: '1.5px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    {
      backgroundColor: accent(16),
    },
  '.cm-selectionMatch': { backgroundColor: accent(8) },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in oklch, var(--warning) 30%, transparent)' },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in oklch, var(--warning) 55%, transparent)',
  },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: accent(12), outline: `1px solid ${accent(30)}` },
  '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'transparent', color: 'var(--code-invalid)' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: FAINT_INK,
    borderRight: `1px solid ${DIVIDER}`,
    paddingRight: '6px',
  },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '2.5ch', padding: '0 4px 0 12px' },
  '.cm-placeholder': { color: FAINT_INK },
  '.cm-tooltip': {
    backgroundColor: 'var(--popover)',
    color: 'var(--popover-foreground)',
    border: '1px solid var(--popover-outline)',
    borderRadius: 'var(--radius)',
    boxShadow: POPUP_SHADOW,
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-code)',
    fontSize: '0.75rem',
    maxHeight: '15em',
    padding: '4px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    padding: '1px 8px 1px 2px',
    borderRadius: 'calc(var(--radius) * 0.6)',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--accent)',
    color: 'var(--accent-foreground)',
  },
  '.cm-completionIcon': { opacity: '1', color: FAINT_INK, filter: 'grayscale(1)' },
  '.cm-completionDetail': { marginLeft: '1em', color: 'var(--muted-foreground)', fontStyle: 'normal' },
  '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '500' },
  '.cm-panels': { backgroundColor: 'transparent', color: 'var(--foreground)' },
  '.cm-panels-bottom': { borderTop: `1px solid ${DIVIDER}` },
  '.cm-panels-top': { borderBottom: `1px solid ${DIVIDER}` },
  '.cm-panel.cm-search': { fontFamily: 'var(--font-interface)', fontSize: '0.75rem', padding: '4px 8px' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': {
    font: 'inherit',
    color: 'inherit',
    border: '1px solid var(--input)',
    borderRadius: 'calc(var(--radius) * 0.6)',
    background: 'transparent',
    backgroundImage: 'none',
    padding: '1px 6px',
  },
  '.cm-panel.cm-search label': { fontSize: 'inherit' },
  '.cm-panel.cm-search [name=close]': { border: 'none', color: 'var(--muted-foreground)' },
})

interface CodeEditorProps {
  value: string
  onChange: (value: string) => void
  onSubmit?: (text: string) => void
  onSelectionChange?: (text: string) => void
  extensions?: Extension
  placeholder?: string
  variant?: 'standalone' | 'embedded'
  className?: string
  'aria-label'?: string
}

function useCodeEditor(options: CodeEditorInitialOptions) {
  const editor = useLocalStore(() => createCodeEditorController(options))
  useLayoutEffect(() => {
    editor.sync(options)
  })
  return editor.mount
}

export function CodeEditor({
  value,
  onChange,
  onSubmit,
  onSelectionChange,
  extensions = NO_EXTENSIONS,
  placeholder,
  variant = 'standalone',
  className,
  'aria-label': ariaLabel,
}: CodeEditorProps) {
  const ref = useCodeEditor({
    value,
    onChange,
    onSubmit,
    onSelectionChange,
    extensions,
    theme,
    placeholder,
    ariaLabel,
  })

  return (
    <div
      ref={ref}
      className={cn(
        'flex flex-col overflow-hidden transition-colors',
        variant === 'standalone'
          ? 'border-input bg-code hover:not-focus-within:border-input-hover focus-within:border-input-focus resize-y rounded-md border'
          : 'rounded-none border-0 bg-transparent',
        className,
      )}
    />
  )
}
