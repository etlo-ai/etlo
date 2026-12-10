import { createStore } from '~/lib/store'

export function createSecretField() {
  let latestSave = 0
  return createStore('', (_read, publish) => ({
    edit: (value: string) => publish(value),
    submit: <Value>(value: Value, send: (value: Value) => Promise<unknown>) => {
      const save = ++latestSave
      void send(value).then(
        () => {
          if (save === latestSave) publish('')
        },
        () => {},
      )
    },
  }))
}
