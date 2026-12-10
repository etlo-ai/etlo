import { createStore } from '~/lib/store'

export function createConnectionStringField() {
  return createStore('', (_read, publish) => ({
    edit: (value: string) => publish(value),
    submit: (text: string, onPaste: (text: string) => void) => {
      publish('')
      if (text.trim()) onPaste(text)
    },
  }))
}
