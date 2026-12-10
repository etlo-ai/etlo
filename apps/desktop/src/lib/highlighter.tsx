import { loadTokenizer, type CodeTokenizerState } from '~/lib/code-tokens'
import { createLoadedStore } from '~/lib/loaded-store'

export const highlighters = createLoadedStore(loadHighlighter)

async function loadHighlighter(language: string) {
  const tokenizer = await loadTokenizer(language)
  if (!tokenizer) return null

  return {
    highlight(code: string, state?: CodeTokenizerState) {
      const tokenized = tokenizer.tokenize(code, state)
      return {
        lines: tokenized.lines.map((line) =>
          line.map((token, index) => (
            <span key={index} style={token.style}>
              {token.content}
            </span>
          )),
        ),
        state: tokenized.state,
      }
    },
  }
}
