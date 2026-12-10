import { colorParts } from '@etlo/theme'
import { createStore } from '~/lib/store'

export interface ColorFieldEditOptions {
  translucent: boolean
  onChange: (color: string) => void
}

export function displayedColorText(typed: string | undefined, value: string): string {
  return typed ?? value
}

export function createColorFieldStore() {
  return createStore<
    string | undefined,
    {
      edit: (next: string, options: ColorFieldEditOptions) => void
      blur: () => void
    }
  >(undefined, (_read, publish) => ({
    edit: (next, { translucent, onChange }) => {
      publish(next)
      if (colorParts(next, { translucent })) onChange(next.trim())
    },
    blur: () => publish(undefined),
  }))
}
