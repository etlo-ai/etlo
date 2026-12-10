import { FIRST_LINE, HELD_AT_SCHEMA, heldEntry } from './held.ts'
import type { Rule } from './index.ts'

interface MaxFileTokensOptions {
  max?: number
  exempt?: Record<string, string>
}

const CHARS_PER_TOKEN = 4

const DEFAULT_MAX_TOKENS = 5000

const HELD_STEP_TOKENS = 100

const heldEntryFor = (tokens: number) => Math.ceil(tokens / HELD_STEP_TOKENS) * HELD_STEP_TOKENS

const SPLIT = 'Split the file along a seam: a module of its own for one job the file does.'

export const maxFileTokens: Rule = {
  meta: {
    schema: [
      {
        type: 'object',
        properties: {
          max: { type: 'integer' },
          exempt: { type: 'object', additionalProperties: { type: 'string' } },
          heldAt: HELD_AT_SCHEMA,
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const [options = {}] = context.options as [MaxFileTokensOptions?]
    const max = options.max ?? DEFAULT_MAX_TOKENS
    const exempt = Object.keys(options.exempt ?? {}).some((path) => context.filename.endsWith(`/${path}`))
    if (exempt) return {}
    const report = (message: string) => context.report({ loc: FIRST_LINE, message })
    return {
      Program() {
        const tokens = Math.ceil(context.sourceCode.text.length / CHARS_PER_TOKEN)
        const held = heldEntry(context)
        const about = `This file is about ${tokens} tokens (characters / ${CHARS_PER_TOKEN})`
        if (held === undefined) {
          if (tokens > max) report(`${about}, over the ${max}-token budget. ${SPLIT}`)
          return
        }
        const entry = `\`etlo/max-file-tokens\` in .oxlintrc.json holds it at ${held}`
        if (tokens > held) {
          report(`${about}, and ${entry}, so it doesn't grow. ${SPLIT}`)
        } else if (tokens <= max) {
          report(`${about}, within the ${max}-token budget, and ${entry}: remove its entry.`)
        } else if (held - tokens >= 2 * HELD_STEP_TOKENS) {
          report(`${about}, and ${entry}. An entry only shrinks: lower it to ${heldEntryFor(tokens)}.`)
        }
      },
    }
  },
}
