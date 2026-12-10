import { glossaryTerms } from './glossary-terms.ts'
import { maxComplexity } from './max-complexity.ts'
import { maxFileTokens } from './max-file-tokens.ts'
import { noComponentState } from './no-component-state.ts'
import { noDoubleCast } from './no-double-cast.ts'

export const HELD_RULES = {
  'no-component-state': noComponentState,
  'no-double-cast': noDoubleCast,
  'glossary-terms': glossaryTerms,
  'max-file-tokens': maxFileTokens,
  'max-complexity': maxComplexity,
}
