import type { ConnectorSummary } from '~/lib/engine'

export type Setup = NonNullable<ConnectorSummary['setup']>
export type SetupStep = Setup['steps'][number]
export type ConfigField = ConnectorSummary['configFields'][number]

export function doneSteps(steps: SetupStep[], filled: (key: string) => boolean) {
  const done: boolean[] = []
  let next = false
  for (const step of steps.toReversed()) {
    const fields = step.fields ?? []
    const own: boolean = fields.length > 0 ? fields.every(filled) : next
    done.unshift(own)
    next = own
  }
  return done
}

export function fieldsOutsideSteps(setup: Setup | null | undefined, fields: ConfigField[]) {
  const placed = new Set(setup?.steps.flatMap((step) => step.fields ?? []))
  return fields.filter((field) => !placed.has(field.key))
}

export type SetupPage =
  | {
      kind: 'step'
      step: SetupStep
      fields: ConfigField[]
      intro?: string
      notes: string[]
    }
  | { kind: 'finish'; fields: ConfigField[] }

export function setupPages(setup: Setup | null | undefined, fields: ConfigField[]): SetupPage[] {
  const steps = setup?.steps ?? []
  const stepPages = steps.map((step, index): SetupPage => {
    const page: SetupPage = {
      kind: 'step',
      step,
      fields: fields.filter((field) => step.fields?.includes(field.key)),
      notes: setup?.notes ?? [],
    }
    return index === 0 && setup?.intro ? { ...page, intro: setup.intro } : page
  })
  return [...stepPages, { kind: 'finish', fields: fieldsOutsideSteps(setup, fields) }]
}

export const pageTitle = (page: SetupPage) => (page.kind === 'step' ? page.step.title : 'Name and refresh')

export const pageDone = (page: SetupPage, done: (key: string) => boolean) =>
  page.fields.filter((field) => field.required).every((field) => done(field.key))

export function linkHost(url: string) {
  return new URL(url).host.replace(/^www\./, '')
}
