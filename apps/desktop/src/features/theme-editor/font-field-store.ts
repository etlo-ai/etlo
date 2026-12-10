import { isFontName } from '@etlo/theme'
import { createStore } from '~/lib/store'

export function fontFieldText(typed: string | undefined, committed: string | undefined): string {
  return typed ?? committed ?? ''
}

export function isFontTextInvalid(text: string): boolean {
  const trimmed = text.trim()
  return trimmed !== '' && !isFontName(trimmed)
}

export function createFontField() {
  return createStore<
    string | undefined,
    {
      edit: (next: string, onValid: (name: string | undefined) => void) => void
      blur: () => void
    }
  >(undefined, (_read, publish) => ({
    edit: (next, onValid) => {
      publish(next)
      const name = next.trim()
      if (name === '') onValid(undefined)
      else if (isFontName(name)) onValid(name)
    },
    blur: () => publish(undefined),
  }))
}
