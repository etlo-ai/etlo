import { createStore } from '~/lib/store'

export function createDatePickerStore() {
  return createStore(false, (_read, publish) => ({
    setOpen: (open: boolean) => publish(open),
    pick: (day: string, onChange: (day: string) => void) => {
      onChange(day)
      publish(false)
    },
  }))
}
