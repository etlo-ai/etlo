import type { FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Switch } from '~/components/ui/switch'
import { toast } from '~/components/ui/toast'
import {
  canSubmitPasswordForm,
  createPasswordForm,
  createProfileNameField,
  MIN_PASSWORD_LENGTH,
  passwordFormProblem,
} from '~/features/settings/account-store'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowActions,
  SettingsRowsSkeleton,
  SettingsValue,
} from '~/features/settings/settings-row'
import { ROLE_LABELS, useAccount, useSignOut } from '~/lib/auth'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

function PasswordGroup({ hasSession }: { hasSession: boolean }) {
  const passwordStore = useLocalStore(createPasswordForm)
  const passwordForm = useStore(passwordStore)

  const savePassword = useMutation({
    mutationFn: () =>
      client.account.changePassword({
        currentPassword: passwordForm.currentPassword,
        newPassword: passwordForm.newPassword,
        revokeOtherSessions: passwordForm.revokeOtherSessions,
      }),
    onSuccess: () => {
      passwordStore.reset()
      toast({ title: 'Password updated', type: 'success' })
    },
    onError: (error) =>
      toast({ title: "Couldn't change password", description: error.message, type: 'error' }),
  })

  const mismatch =
    passwordForm.confirmPassword.length > 0 && passwordForm.newPassword !== passwordForm.confirmPassword
  const passwordReady = canSubmitPasswordForm(passwordForm)
  const revokeLabel = hasSession ? 'Sign out other devices' : 'Sign out remote devices'
  const revokeDescription = hasSession
    ? 'End sessions on other devices after saving.'
    : 'End signed-in browser and remote sessions.'

  function onPasswordSubmit(event: FormEvent) {
    event.preventDefault()
    if (passwordFormProblem(passwordForm) !== null || savePassword.isPending) return
    savePassword.mutate()
  }

  return (
    <SettingsGroup title="Password" note={`At least ${MIN_PASSWORD_LENGTH} characters.`}>
      <form onSubmit={onPasswordSubmit} className="contents">
        <SettingsRow title="Current password">
          <Input
            aria-label="Current password"
            type="password"
            autoComplete="current-password"
            className="w-56"
            value={passwordForm.currentPassword}
            disabled={savePassword.isPending}
            onChange={(event) => passwordStore.setCurrentPassword(event.target.value)}
          />
        </SettingsRow>
        <SettingsRow title="New password">
          <Input
            aria-label="New password"
            type="password"
            autoComplete="new-password"
            className="w-56"
            value={passwordForm.newPassword}
            disabled={savePassword.isPending}
            onChange={(event) => passwordStore.setNewPassword(event.target.value)}
          />
        </SettingsRow>
        <SettingsRow
          title="Confirm new password"
          description={
            mismatch ? (
              <span className="text-destructive-foreground">Passwords do not match.</span>
            ) : undefined
          }
        >
          <Input
            aria-label="Confirm new password"
            type="password"
            autoComplete="new-password"
            className="w-56"
            value={passwordForm.confirmPassword}
            disabled={savePassword.isPending}
            onChange={(event) => passwordStore.setConfirmPassword(event.target.value)}
          />
        </SettingsRow>
        <SettingsRow title={revokeLabel} description={revokeDescription}>
          <Switch
            aria-label={revokeLabel}
            checked={passwordForm.revokeOtherSessions}
            disabled={savePassword.isPending}
            onCheckedChange={passwordStore.setRevokeOtherSessions}
          />
        </SettingsRow>
        <SettingsRow title="Update password">
          <Button type="submit" disabled={!passwordReady} pending={savePassword.isPending}>
            Update password
          </Button>
        </SettingsRow>
      </form>
    </SettingsGroup>
  )
}

function SessionsGroup({ hasSession }: { hasSession: boolean }) {
  const signOut = useSignOut()
  const revokeOthers = useMutation({
    mutationFn: () => client.account.revokeSessions(),
    onSuccess: () =>
      toast({
        title: hasSession ? 'Signed out of other devices' : 'Signed out of all devices',
        type: 'success',
      }),
    onError: (error) =>
      toast({ title: "Couldn't sign out devices", description: error.message, type: 'error' }),
  })

  return (
    <SettingsGroup title="Sessions">
      <SettingsRow
        title={hasSession ? 'Other devices' : 'Remote devices'}
        description={hasSession ? 'Sign out everywhere else.' : 'Sign out all browser and remote sessions.'}
      >
        <Button variant="outline" pending={revokeOthers.isPending} onClick={() => revokeOthers.mutate()}>
          {hasSession ? 'Sign out other devices' : 'Sign out all devices'}
        </Button>
      </SettingsRow>
      {hasSession && (
        <SettingsRow title="This device" description="End your current session.">
          <SettingsRowActions>
            <Button variant="outline" pending={signOut.isPending} onClick={() => signOut.mutate()}>
              Sign out
            </Button>
          </SettingsRowActions>
        </SettingsRow>
      )}
    </SettingsGroup>
  )
}

export function AccountSection() {
  const account = useAccount()
  const queryClient = useQueryClient()
  const nameField = useLocalStore(createProfileNameField)
  const nameDraft = useStore(nameField)

  const saveName = useMutation({
    mutationFn: (name: string) => client.account.updateProfile(name),
    onSuccess: () => {
      nameField.reset()
      void queryClient.invalidateQueries({ queryKey: queryKeys.account })
      void queryClient.invalidateQueries({ queryKey: queryKeys.me })
      void queryClient.invalidateQueries({ queryKey: queryKeys.members })
      toast({ title: 'Display name updated', type: 'success' })
    },
    onError: (error) =>
      toast({ title: "Couldn't update display name", description: error.message, type: 'error' }),
  })

  if (!account.data) {
    return (
      <SettingsGroup title="Profile">
        <SettingsRowsSkeleton rows={3} control="field" />
      </SettingsGroup>
    )
  }

  const savedName = account.data.name
  const shownName = nameDraft.kind === 'editing' ? nameDraft.value : savedName
  const trimmedName = shownName.trim()
  const nameDirty = nameDraft.kind === 'editing' && trimmedName !== '' && trimmedName !== savedName

  function onNameSubmit(event: FormEvent) {
    event.preventDefault()
    if (!nameDirty || saveName.isPending) return
    saveName.mutate(trimmedName)
  }

  return (
    <>
      <SettingsGroup title="Profile">
        <SettingsRow title="Display name" description="Shown in history and member lists.">
          <form onSubmit={onNameSubmit} className="flex items-center gap-2">
            <Input
              aria-label="Display name"
              className="w-56"
              maxLength={80}
              value={shownName}
              disabled={saveName.isPending}
              onChange={(event) => nameField.edit(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') nameField.reset()
              }}
            />
            {nameDirty && (
              <Button type="submit" size="sm" pending={saveName.isPending}>
                Save
              </Button>
            )}
          </form>
        </SettingsRow>
        <SettingsRow title="Email" description="Used to sign in.">
          <SettingsValue>{account.data.email}</SettingsValue>
        </SettingsRow>
        <SettingsRow title="Role" description="Your access in this workspace.">
          <SettingsValue>{ROLE_LABELS[account.data.role]}</SettingsValue>
        </SettingsRow>
      </SettingsGroup>

      <PasswordGroup hasSession={account.data.hasSession} />
      <SessionsGroup hasSession={account.data.hasSession} />
    </>
  )
}
