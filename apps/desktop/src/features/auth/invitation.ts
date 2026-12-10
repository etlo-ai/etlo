import { useQueryClient } from '@tanstack/react-query'
import { queryKeys } from '~/lib/query-keys'
import { clearUnauthorized } from '~/lib/session'

export function invitationInUrl() {
  return new URLSearchParams(location.search).get('invitation') ?? undefined
}

export function forgetInvitationInUrl() {
  if (invitationInUrl() === undefined) return
  history.replaceState(null, '', location.pathname)
}

export function useSignedIn() {
  const queryClient = useQueryClient()
  return () => {
    clearUnauthorized()
    // React Query: a refetch keeps a failed query's error while it still holds data from before; a reset clears both.
    void queryClient.resetQueries({ queryKey: queryKeys.me })
  }
}

export function useJoined() {
  const signedIn = useSignedIn()
  return () => {
    forgetInvitationInUrl()
    signedIn()
  }
}

export type InvitationAnswer = 'joined' | 'signed-in'

export type InvitationMove = 'forget-invitation-and-sign-in' | 'sign-in-keeping-invitation'

export const invitationMove = (answer: InvitationAnswer): InvitationMove =>
  answer === 'joined' ? 'forget-invitation-and-sign-in' : 'sign-in-keeping-invitation'

let handedOverJoinError: string | undefined

export function handOverJoinError(message: string) {
  handedOverJoinError = message
}

export const joinErrorHandedOver = () => handedOverJoinError

export function clearJoinError() {
  handedOverJoinError = undefined
}
