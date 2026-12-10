import type { DecisionNumber } from '~/features/specimen/design-decisions'
import { createStore } from '~/lib/store'

export const SPECIMEN_TABS = [
  { value: 'decisions', label: 'Decisions' },
  { value: 'pages', label: 'Pages' },
  { value: 'components', label: 'Components' },
  { value: 'icons', label: 'Icons' },
] as const

export type SpecimenTab = (typeof SPECIMEN_TABS)[number]['value']

export interface SpecimenState {
  tab: SpecimenTab
  scrollTo: DecisionNumber | 'nowhere'
}

export function specimenTabOf(param: string | null): SpecimenTab {
  return SPECIMEN_TABS.find((tab) => tab.value === param)?.value ?? 'decisions'
}

export function createSpecimenStore(search: string, replaceUrl: (url: string) => void) {
  const initial: SpecimenState = {
    tab: specimenTabOf(new URLSearchParams(search).get('specimen')),
    scrollTo: 'nowhere',
  }
  return createStore(initial, (read, publish) => ({
    show: (tab: SpecimenTab) => {
      replaceUrl(`?specimen=${tab}`)
      publish({ tab, scrollTo: 'nowhere' })
    },
    openDecision: (number: DecisionNumber) => {
      replaceUrl('?specimen=decisions')
      publish({ tab: 'decisions', scrollTo: number })
    },
    arrived: () => {
      if (read().scrollTo !== 'nowhere') publish({ ...read(), scrollTo: 'nowhere' })
    },
  }))
}

export type SpecimenStore = ReturnType<typeof createSpecimenStore>
