import * as React from 'react'

import type { CodeTokenizerState } from '~/lib/code-tokens'
import { highlightedSoFar, NOTHING_HIGHLIGHTED, type HighlightedSoFar } from '~/lib/highlighted-so-far'
import { highlighters } from '~/lib/highlighter'

const withoutEmptyLastLine = (value: string) => (value.endsWith('\n') ? value.slice(0, -1) : value)

export function useHighlightedCode(value: string, language: string) {
  const code = withoutEmptyLastLine(value)
  const askAndHearLoads = (onLoad: () => void) => {
    highlighters.ask(language)
    return highlighters.subscribe(onLoad)
  }
  const highlighter = React.useSyncExternalStore(askAndHearLoads, () => highlighters.read(language)) ?? null

  const [done, setDone] =
    React.useState<HighlightedSoFar<React.ReactNode, CodeTokenizerState>>(NOTHING_HIGHLIGHTED)
  const next = highlightedSoFar(done, highlighter, code)

  if (next !== done) {
    // oxlint-disable-next-line etlo/no-setter-in-render -- a cache of the lines already highlighted, kept in the render that highlights more: work saved, not a decision (ADR 0024)
    setDone(next)
  }

  const tail = code.slice(next.text.length)

  if (!highlighter) return code.split('\n')
  return [...next.lines, highlighter.highlight(tail, next.state).lines[0]]
}
