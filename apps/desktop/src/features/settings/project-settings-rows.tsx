import type { FormEvent } from 'react'
import type { WeekStart } from '@etlo/calendar'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { toast } from '~/components/ui/toast'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import { createProjectNameField } from '~/features/settings/project-name-store'
import {
  SettingsRow,
  SettingsRowActions,
  SettingsRowsSkeleton,
  SettingsValue,
} from '~/features/settings/settings-row'
import { canEdit, useMe } from '~/lib/auth'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client } from '~/lib/engine'
import { workspaceLabel } from '~/lib/format'
import { formattingStore } from '~/lib/formatting'
import { CURRENCY_OPTIONS, WEEK_START_OPTIONS, useProjectSettings } from '~/lib/project'
import { queryKeys } from '~/lib/query-keys'

function currencyItems(current: string) {
  if (CURRENCY_OPTIONS.some((option) => option.value === current)) return CURRENCY_OPTIONS
  return [...CURRENCY_OPTIONS, { value: current, label: current }]
}

export function WorkspaceNameRow({ workspacePath }: { workspacePath: string | undefined }) {
  const me = useMe()
  const project = useProjectSettings()
  const queryClient = useQueryClient()
  const field = useLocalStore(createProjectNameField)
  const draft = useStore(field)
  const save = useMutation({
    mutationFn: (name: string | null) => client.project.set({ name }),
    onSuccess: (changed) => {
      queryClient.setQueryData(queryKeys.project, changed.project)
      field.reset()
      const label = changed.project.name
      undoToast(
        label ? `Workspace renamed to ${label}` : 'Workspace name cleared',
        changed.commit,
        'Put the workspace name back',
      )
    },
    onError: (error) => toast.error(error.message),
  })

  if (!project.data || !me.data) return <SettingsRowsSkeleton rows={1} control="field" />
  const savedName = project.data.name ?? ''
  const shown = draft.kind === 'editing' ? draft.value : savedName
  const trimmed = shown.trim()
  const dirty = draft.kind === 'editing' && trimmed !== savedName
  const fallbackName = workspaceLabel(workspacePath)

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (!dirty || save.isPending) return
    save.mutate(trimmed === '' ? null : trimmed)
  }

  return (
    <SettingsRow title="Workspace name" description="Shown in the sidebar and to colleagues.">
      {canEdit(me.data.role) ? (
        <form onSubmit={onSubmit} className="flex items-center gap-2">
          <Input
            aria-label="Workspace name"
            className="w-56"
            placeholder={fallbackName}
            maxLength={80}
            value={shown}
            disabled={save.isPending}
            onChange={(event) => field.edit(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') field.reset()
            }}
          />
          {dirty && (
            <Button type="submit" size="sm" pending={save.isPending}>
              Save
            </Button>
          )}
        </form>
      ) : (
        <SettingsValue>{project.data.name ?? fallbackName}</SettingsValue>
      )}
    </SettingsRow>
  )
}

export function ProjectCurrencyRow() {
  const me = useMe()
  const project = useProjectSettings()
  const queryClient = useQueryClient()
  const save = useMutation({
    mutationFn: (currency: string) => client.project.set({ currency }),
    onSuccess: (changed) => {
      queryClient.setQueryData(queryKeys.project, changed.project)
      formattingStore.setDefaultCurrency(changed.project.currency)
      undoToast(
        `Default currency set to ${changed.project.currency}`,
        changed.commit,
        'Put the default currency back',
      )
    },
    onError: (error) => toast.error(error.message),
  })

  if (!project.data || !me.data) return <SettingsRowsSkeleton rows={1} control="field" />
  const items = currencyItems(project.data.currency)
  const label = items.find((item) => item.value === project.data.currency)?.label ?? project.data.currency

  return (
    <SettingsRow title="Default currency" description="Fallback when a dashboard doesn’t set one.">
      {canEdit(me.data.role) ? (
        <Select
          items={[...items]}
          value={project.data.currency}
          onValueChange={(value) => {
            if (value && value !== project.data.currency) save.mutate(value)
          }}
        >
          <SelectTrigger aria-label="Default currency" className="w-52" disabled={save.isPending}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <SettingsValue>{label}</SettingsValue>
      )}
    </SettingsRow>
  )
}

export function ProjectWeekStartRow() {
  const me = useMe()
  const project = useProjectSettings()
  const queryClient = useQueryClient()
  const save = useMutation({
    mutationFn: (weekStart: WeekStart) => client.project.set({ weekStart }),
    onSuccess: (changed) => {
      queryClient.setQueryData(queryKeys.project, changed.project)
      undoToast(
        `Weeks now start on ${changed.project.weekStart === 'sunday' ? 'Sunday' : 'Monday'}`,
        changed.commit,
        'Put the week start back',
      )
    },
    onError: (error) => toast.error(error.message),
  })

  if (!project.data || !me.data) return <SettingsRowsSkeleton rows={1} control="field" />
  const label = project.data.weekStart === 'sunday' ? 'Sunday' : 'Monday'

  return (
    <SettingsRow title="Start of week" description="For weekly buckets, calendars and This week.">
      {canEdit(me.data.role) ? (
        <SettingsRowActions>
          <Select
            items={[...WEEK_START_OPTIONS]}
            value={project.data.weekStart}
            onValueChange={(value) => {
              if (value && value !== project.data.weekStart) save.mutate(value as WeekStart)
            }}
          >
            <SelectTrigger aria-label="Start of week" className="w-36" disabled={save.isPending}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WEEK_START_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRowActions>
      ) : (
        <SettingsValue>{label}</SettingsValue>
      )}
    </SettingsRow>
  )
}
