import type { client, PublishOutcome } from '~/lib/engine'

type TestOutcome = Awaited<ReturnType<typeof client.connectors.test>>

interface AnswerToast {
  title: string
  type?: 'success'
}

export const publishAnswerToasts = (name: string, outcome: PublishOutcome): AnswerToast[] =>
  outcome.published
    ? [{ title: `Published ${name} ${outcome.version} to the community`, type: 'success' }]
    : []

export const testAnswerToasts = (outcome: TestOutcome): AnswerToast[] =>
  outcome.status === 'needs_settings'
    ? [{ title: `Add ${outcome.missing.map((setting) => setting.label).join(', ')} in Settings first` }]
    : []
