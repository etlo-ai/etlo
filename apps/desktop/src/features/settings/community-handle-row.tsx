import { isReservedCommunityAuthor, normalizeCommunityAuthor } from '@etlo/connector-sdk/community-id'
import type { FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { createCommunityHandleField } from '~/features/settings/community-handle-store'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowActions,
  SettingsValue,
} from '~/features/settings/settings-row'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

export function CommunityHandleGroup() {
  const settings = useQuery({ queryKey: queryKeys.settings, queryFn: client.settings.get })
  const queryClient = useQueryClient()
  const field = useLocalStore(createCommunityHandleField)
  const { value, problem } = useStore(field)
  const save = useMutation({
    mutationFn: (handle: string | null) => client.settings.setCommunityHandle(handle),
    onSuccess: (answer) => {
      if (answer.claimed) queryClient.setQueryData(queryKeys.settings, answer.settings)
    },
  })
  if (!settings.data || !settings.data.canPublishToCommunity) return null
  const handle = settings.data.communityHandle
  const normalized = normalizeCommunityAuthor(value)

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!normalized) return
    field.submit(value, save.mutateAsync)
  }

  return (
    <SettingsGroup
      title="Community"
      note="Your publishing key is created automatically and stored in this computer's keychain."
    >
      <SettingsRow title="Publisher handle" description={handleNote(handle, problem ?? save.error?.message)}>
        {handle ? (
          <SettingsRowActions>
            <SettingsValue>
              <span className="font-mono">@{handle}</span>
            </SettingsValue>
            {!isReservedCommunityAuthor(handle) && (
              <Button
                type="button"
                variant="outline"
                pending={save.isPending}
                onClick={() => field.submit(null, save.mutateAsync)}
              >
                Reset
              </Button>
            )}
          </SettingsRowActions>
        ) : (
          <form className="flex w-72 gap-2" onSubmit={submit}>
            <InputGroup className="flex-1">
              <InputGroupAddon>@</InputGroupAddon>
              <InputGroupInput
                aria-label="Publisher handle"
                className="font-mono"
                placeholder="your-handle"
                value={value}
                onChange={(event) => field.edit(event.target.value)}
              />
            </InputGroup>
            <Button type="submit" pending={save.isPending} disabled={!normalized}>
              Claim
            </Button>
          </form>
        )}
      </SettingsRow>
    </SettingsGroup>
  )
}

function handleNote(handle: string | null, error: string | undefined) {
  if (error) return <span className="text-destructive-foreground">{error}</span>
  if (handle) return `Connectors you publish appear under @${handle}.`
  return 'Pick a handle here, or the first time you publish a connector.'
}
