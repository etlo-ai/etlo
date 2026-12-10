import type { FormEvent } from 'react'
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { XIcon } from 'lucide-react'
import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { PanelNotice } from '~/components/panel-notice'
import { TrustScreen } from '~/components/trust-screen'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { toast } from '~/components/ui/toast'
import {
  canSendInvite,
  createInviteForm,
  createMemberRemoval,
  type InviteFormState,
} from '~/features/settings/members-store'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowActions,
  SettingsRowsSkeleton,
  SettingsValue,
} from '~/features/settings/settings-row'
import {
  canManageMembers,
  invitationLink,
  ROLE_LABELS,
  ROLES,
  servedUiUrl,
  useMe,
  type Invitation,
  type Member,
  type Role,
} from '~/lib/auth'
import { desktop } from '~/lib/desktop'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { timeUntil } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

const INVITE_ROLES = ROLES.filter((role) => role !== 'owner')

const roleItems = (roles: Role[]) => roles.map((role) => ({ value: role, label: ROLE_LABELS[role] }))

function useRefreshMembers() {
  const queryClient = useQueryClient()
  return () => void queryClient.invalidateQueries({ queryKey: queryKeys.members })
}

export function MembersSection() {
  const me = useMe()
  const list = useQuery({ queryKey: queryKeys.members, queryFn: client.members.list })
  const manager = me.data !== undefined && canManageMembers(me.data.role)
  return (
    <>
      <TrustScreen kind="members" />
      <SettingsGroup
        title="Members"
        note="Viewers read. Members edit and chat. Admins manage sources, agent and members. Owners can transfer ownership."
      >
        {list.isPending && <SettingsRowsSkeleton rows={2} control="field" />}
        {list.error && (
          <PanelNotice
            tone="error"
            action={
              <Button
                variant="outline"
                size="sm"
                pending={list.isFetching}
                onClick={() => void list.refetch()}
              >
                Retry
              </Button>
            }
          >
            Couldn't load the members. {list.error.message}
          </PanelNotice>
        )}
        {list.data?.members.map((member) => (
          <MemberRow
            key={member.id}
            member={member}
            self={member.userId === me.data?.subject.id}
            manager={manager}
          />
        ))}
      </SettingsGroup>
      <InviteGroup invitations={list.data?.invitations ?? []} />
    </>
  )
}

function MemberRow({ member, self, manager }: { member: Member; self: boolean; manager: boolean }) {
  const refresh = useRefreshMembers()
  const change = useMutation({
    mutationFn: (role: Role) => client.members.setRole(member.id, role),
    onSettled: refresh,
    onError: (error) => reportError(error, `change ${member.name}'s role`),
  })
  const removal = useLocalStore(createMemberRemoval)
  const confirming = useStore(removal)
  const remove = useMutation({
    mutationFn: () => client.members.remove(member.id),
    onSettled: refresh,
    onError: (error) => reportError(error, `remove ${member.name}`),
  })
  const editable = manager && !self
  return (
    <SettingsRow title={self ? `${member.name} (you)` : member.name} description={member.email}>
      <SettingsRowActions>
        {editable ? (
          <Select
            items={roleItems(ROLES)}
            value={member.role}
            onValueChange={(value) => value && change.mutate(value as Role)}
          >
            <SelectTrigger aria-label={`Role of ${member.name}`} className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ROLES.map((role) => (
                <SelectItem key={role} value={role}>
                  {ROLE_LABELS[role]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <SettingsValue>{ROLE_LABELS[member.role]}</SettingsValue>
        )}
        {editable && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Remove ${member.name}`}
            tooltip="Remove member"
            disabled={remove.isPending}
            onClick={removal.open}
          >
            <XIcon />
          </Button>
        )}
      </SettingsRowActions>
      <RemoveMemberDialog
        name={member.name}
        open={confirming}
        onOpenChange={removal.setOpen}
        pending={remove.isPending}
        onConfirm={() => removal.confirm(() => remove.mutateAsync())}
      />
    </SettingsRow>
  )
}

interface RemoveMemberDialogProps {
  name: string
  open: boolean
  onOpenChange: (open: boolean) => void
  pending: boolean
  onConfirm: () => void
}

export function RemoveMemberDialog({
  name,
  open,
  onOpenChange,
  pending,
  onConfirm,
}: RemoveMemberDialogProps) {
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Remove ${name}?`}
      description="They lose access to this workspace. Invite them again to restore it."
      action="Remove member"
      pending={pending}
      onConfirm={onConfirm}
    />
  )
}

function useInviteBase() {
  const bridge = desktop
  const sharing = useQuery({
    queryKey: queryKeys.sharing,
    queryFn: bridge ? () => bridge.sharing.get() : skipToken,
  })
  const shared = sharing.data?.urls[0]
  return servedUiUrl() ?? (shared ? `${shared}/` : undefined)
}

async function copyLink(link: string) {
  try {
    await navigator.clipboard.writeText(link)
    toast({ title: 'Invitation link copied', type: 'success' })
  } catch (error) {
    toast({ title: "Couldn't copy", description: (error as Error).message, type: 'error' })
  }
}

function InviteGroup({ invitations }: { invitations: Invitation[] }) {
  const formStore = useLocalStore(createInviteForm)
  const form = useStore(formStore)
  const base = useInviteBase()
  const refresh = useRefreshMembers()
  const send = useMutation({
    mutationFn: ({ email, role }: InviteFormState) => client.invitations.create(email, role),
    onSuccess: refresh,
    onError: (error, { email }) => reportError(error, `invite ${email}`),
  })

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    formStore.submit(send.mutateAsync)
  }

  return (
    <SettingsGroup
      title="Invite"
      note="No email is sent — share the link yourself. Only that address can use it."
    >
      <SettingsRow title="Invite a colleague" description="They sign up with this email and role.">
        <form className="flex items-center gap-2" onSubmit={onSubmit}>
          <Input
            type="email"
            aria-label="Email"
            placeholder="name@company.com"
            className="w-56"
            value={form.email}
            onChange={(event) => formStore.editEmail(event.target.value)}
          />
          <Select
            items={roleItems(INVITE_ROLES)}
            value={form.role}
            onValueChange={(value) => value && formStore.chooseRole(value as Role)}
          >
            <SelectTrigger aria-label="Role" className="w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {INVITE_ROLES.map((option) => (
                <SelectItem key={option} value={option}>
                  {ROLE_LABELS[option]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button type="submit" pending={send.isPending} disabled={!canSendInvite(form)}>
            Invite
          </Button>
        </form>
      </SettingsRow>
      {invitations.map((invitation) => (
        <InvitationRow key={invitation.id} invitation={invitation} base={base} />
      ))}
    </SettingsGroup>
  )
}

function InvitationRow({ invitation, base }: { invitation: Invitation; base: string | undefined }) {
  const refresh = useRefreshMembers()
  const cancel = useMutation({
    mutationFn: () => client.invitations.cancel(invitation.id),
    onSettled: refresh,
    onError: (error) => reportError(error, `cancel the invitation for ${invitation.email}`),
  })
  const link = base ? invitationLink(base, invitation.id) : undefined
  return (
    <SettingsRow
      title={`${invitation.email} · invited as ${ROLE_LABELS[invitation.role].toLowerCase()}, expires ${timeUntil(Date.parse(invitation.expiresAt))}`}
      description={
        link ??
        'Turn on sharing (Settings → Engine) to get an address colleagues can open; the invitation waits.'
      }
    >
      <SettingsRowActions>
        {link && (
          <Button variant="outline" onClick={() => void copyLink(link)}>
            Copy link
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Cancel the invitation for ${invitation.email}`}
          tooltip="Cancel invitation"
          pending={cancel.isPending}
          onClick={() => cancel.mutate()}
        >
          <XIcon />
        </Button>
      </SettingsRowActions>
    </SettingsRow>
  )
}
