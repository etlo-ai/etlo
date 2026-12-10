import { normalizeCommunityAuthor } from '@etlo/connector-sdk/community-id'
import { createStore } from '~/lib/store'

interface CommunityHandleFieldState {
  value: string
  problem: string | null
}

type ClaimAnswer = { claimed: true } | { claimed: false; problems: { message: string }[] }

export function createCommunityHandleField() {
  let latestSave = 0
  const initial: CommunityHandleFieldState = { value: '', problem: null }
  return createStore(initial, (read, publish) => ({
    edit: (value: string) => publish({ value, problem: null }),
    submit: (value: string | null, send: (handle: string | null) => Promise<ClaimAnswer>) => {
      const save = ++latestSave
      const next = value === null ? null : normalizeCommunityAuthor(value)
      publish({ value: read().value, problem: null })
      void send(next).then(
        (answer) => {
          if (save !== latestSave) return
          if (answer.claimed) {
            publish({ value: '', problem: null })
          } else {
            publish({ value: read().value, problem: answer.problems[0]?.message ?? "Couldn't claim handle." })
          }
        },
        () => {},
      )
    },
  }))
}
