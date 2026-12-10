import { createStore } from '~/lib/store'

export interface PickerOption {
  value: string
  label: string
}

export interface FilteredOptions<Item extends PickerOption> {
  typed: string
  shown: Item[]
  addable: boolean
}

export function filterOptions<Item extends PickerOption>(
  options: readonly Item[],
  search: string,
  allowAdd: boolean,
): FilteredOptions<Item> {
  const typed = search.trim()
  const needle = typed.toLowerCase()
  const shown = options.filter(
    (option) => option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle),
  )
  const addable = allowAdd && typed !== '' && !options.some((option) => option.value === typed)
  return { typed, shown, addable }
}

export function createOptionSearch() {
  return createStore('', (read, publish) => ({
    edit: (value: string) => publish(value),
    clear: () => publish(''),
    addTyped: (onAdd: (value: string) => void) => {
      const typed = read().trim()
      if (typed === '') return
      onAdd(typed)
      publish('')
    },
    submit: (
      options: readonly PickerOption[],
      actions: { onToggle: (value: string) => void; onAdd?: (value: string) => void },
    ) => {
      const { typed, shown, addable } = filterOptions(options, read(), actions.onAdd !== undefined)
      const first = shown[0]
      if (first) {
        actions.onToggle(first.value)
      } else if (addable && actions.onAdd) {
        actions.onAdd(typed)
        publish('')
      }
    },
  }))
}
