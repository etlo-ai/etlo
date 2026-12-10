import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { namedRegions, type Timezone } from '@etlo/calendar'
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '~/components/ui/combobox'
import { toast } from '~/components/ui/toast'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import {
  createTimezoneSearch,
  displayedTimezone,
  namesTimezone,
  regionLabel,
  regionsMatching,
  timezoneQuery,
} from '~/features/settings/project-timezone'
import { SettingsRow, SettingsRowsSkeleton, SettingsValue } from '~/features/settings/settings-row'
import { canEdit, useMe } from '~/lib/auth'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ProjectTimezone } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

const REGIONS = namedRegions()

const ITEM_PRESS = 'item-press'

export function ProjectTimezoneRow() {
  const me = useMe()
  const projectTimezone = useQuery({
    queryKey: queryKeys.projectTimezone,
    queryFn: client.projectTimezone.get,
  })
  if (!projectTimezone.data || !me.data) return <SettingsRowsSkeleton rows={1} control="field" />
  return (
    <SettingsRow title="Project timezone" description={<TimezoneNote current={projectTimezone.data} />}>
      {canEdit(me.data.role) ? (
        <TimezonePicker current={projectTimezone.data} />
      ) : (
        <SettingsValue>{regionLabel(projectTimezone.data.timezone)}</SettingsValue>
      )}
    </SettingsRow>
  )
}

function TimezoneNote({ current }: { current: ProjectTimezone }) {
  if (current.kind === 'problem') {
    return <span className="text-destructive-foreground">{current.problem}</span>
  }
  return 'Days start at midnight here for everyone in this project.'
}

function TimezonePicker({ current }: { current: ProjectTimezone }) {
  const queryClient = useQueryClient()
  const searchStore = useLocalStore(() => createTimezoneSearch(REGIONS))
  const search = useStore(searchStore)
  const set = useMutation({
    mutationFn: (timezone: Timezone) => client.projectTimezone.set(timezone),
    onSuccess: (changed) => {
      queryClient.setQueryData(queryKeys.projectTimezone, changed.timezone)
      void queryClient.invalidateQueries({ queryKey: queryKeys.project })
      undoToast(
        `Days now start at midnight in ${regionLabel(changed.timezone.timezone)}`,
        changed.commit,
        'Put the project timezone back',
      )
    },
    onError: (error) => toast.error(error.message),
  })
  const matching = regionsMatching(REGIONS, timezoneQuery(search))
  return (
    <Combobox
      filter={false}
      value={displayedTimezone(search, current)}
      onValueChange={(next, details) => {
        if (details.reason !== ITEM_PRESS) {
          searchStore.type(next)
          return
        }
        searchStore.pick(next, current, set.mutate)
      }}
      onOpenChange={(open, details) => {
        if (open) {
          searchStore.finishClose()
          return
        }
        const latest = searchStore.getSnapshot()
        if (details.reason === ITEM_PRESS && latest.kind === 'searching') {
          searchStore.pick(latest.query, current, set.mutate)
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open) searchStore.finishClose()
      }}
      openOnFocus
    >
      <ComboboxInput
        className="w-64"
        aria-label="Project timezone"
        placeholder="Search cities and regions…"
        spellCheck={false}
        disabled={set.isPending}
        onFocus={(event) => {
          searchStore.finishClose()
          event.currentTarget.select()
        }}
        onBlur={searchStore.clear}
      />
      <ComboboxContent>
        <ComboboxEmpty>No region matches. Try a city, such as Berlin or New York.</ComboboxEmpty>
        <ComboboxList>
          {matching.map((timezone) => {
            const label = regionLabel(timezone)
            return (
              <ComboboxItem key={timezone} value={label} checked={namesTimezone(current, timezone)}>
                {label}
              </ComboboxItem>
            )
          })}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
}
