import { createStore } from '~/lib/store'

type ProjectNameDraft = { kind: 'idle' } | { kind: 'editing'; value: string }

export function createProjectNameField() {
  return createStore({ kind: 'idle' } as ProjectNameDraft, (_read, publish) => ({
    edit: (value: string) => publish({ kind: 'editing', value }),
    reset: () => publish({ kind: 'idle' }),
  }))
}
