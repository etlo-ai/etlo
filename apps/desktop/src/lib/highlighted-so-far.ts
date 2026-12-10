export interface LineHighlighter<Line, State> {
  highlight(code: string, after?: State): { lines: Line[]; state?: State }
}

export interface HighlightedSoFar<Line, State> {
  highlighter: LineHighlighter<Line, State> | null
  text: string
  lines: Line[]
  state?: State
}

export const NOTHING_HIGHLIGHTED: HighlightedSoFar<never, never> = { highlighter: null, text: '', lines: [] }

export function highlightedSoFar<Line, State>(
  done: HighlightedSoFar<Line, State>,
  highlighter: LineHighlighter<Line, State> | null,
  code: string,
): HighlightedSoFar<Line, State> {
  const goesOn = done.highlighter === highlighter && code.startsWith(done.text)
  const kept: HighlightedSoFar<Line, State> = goesOn ? done : { highlighter, text: '', lines: [] }
  const end = code.lastIndexOf('\n') + 1
  if (!highlighter || end <= kept.text.length) return kept
  const result = highlighter.highlight(code.slice(kept.text.length, end - 1), kept.state)
  return {
    highlighter,
    text: code.slice(0, end),
    lines: [...kept.lines, ...result.lines],
    state: result.state,
  }
}
