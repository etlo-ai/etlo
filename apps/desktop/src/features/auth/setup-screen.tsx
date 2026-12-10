import type { FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { FieldError, FieldGroup } from '~/components/ui/field'
import { toast } from '~/components/ui/toast'
import { AuthField, AuthShell } from '~/features/auth/auth-shell'
import { canSubmitSetup, createSetupForm } from '~/features/auth/setup-store'
import { served, signIn } from '~/lib/auth'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { clearUnauthorized } from '~/lib/session'
import { closeSetup } from '~/lib/setup-flow'

interface SetupScreenProps {
  onSkip?: () => Promise<void>
}

export function SetupScreen({ onSkip }: SetupScreenProps) {
  const queryClient = useQueryClient()
  const formStore = useLocalStore(createSetupForm)
  const form = useStore(formStore)
  const submit = useMutation({
    mutationFn: async () => {
      await client.setup(
        { name: form.name, email: form.email, password: form.password },
        served ? form.token.trim() : undefined,
      )
      if (served) await signIn(form.email, form.password)
    },
    onSuccess: () => {
      closeSetup()
      clearUnauthorized()
      void queryClient.resetQueries({ queryKey: queryKeys.version })
      void queryClient.resetQueries({ queryKey: queryKeys.me })
    },
  })
  const skip = useMutation({
    mutationFn: async () => {
      await onSkip?.()
    },
    onSuccess: closeSetup,
    onError: (error) =>
      toast({ title: "Couldn't turn sharing off", description: error.message, type: 'error' }),
  })

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    submit.mutate()
  }

  return (
    <AuthShell
      trust="setup"
      title="Create the owner account"
      description={
        served
          ? 'This engine has no owner yet. The owner invites everyone else and manages the workspace.'
          : 'Colleagues sign in to your engine with accounts you invite. Yours is the owner account; sharing starts once it exists.'
      }
      footer={
        onSkip && (
          <Button variant="outline" className="w-full" pending={skip.isPending} onClick={() => skip.mutate()}>
            Not now
          </Button>
        )
      }
    >
      <form className="flex flex-col gap-6" onSubmit={onSubmit}>
        <FieldGroup>
          <AuthField
            id="name"
            label="Name"
            autoComplete="name"
            autoFocus
            value={form.name}
            onChange={formStore.editName}
          />
          <AuthField
            id="email"
            label="Email"
            type="email"
            autoComplete="email"
            value={form.email}
            onChange={formStore.editEmail}
          />
          <AuthField
            id="password"
            label="Password"
            type="password"
            autoComplete="new-password"
            value={form.password}
            onChange={formStore.editPassword}
          />
          {served && (
            <AuthField
              id="setup-token"
              label="Setup token"
              value={form.token}
              onChange={formStore.editToken}
              description="Printed in the engine's log when it started. It proves you run the engine, and works once."
            />
          )}
          {submit.error && <FieldError>{submit.error.message}</FieldError>}
        </FieldGroup>
        <Button type="submit" pending={submit.isPending} disabled={!canSubmitSetup(form, served)}>
          Create account
        </Button>
      </form>
    </AuthShell>
  )
}
