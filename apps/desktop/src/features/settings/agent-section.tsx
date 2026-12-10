import { ErrorIcon } from '~/components/icons'
import type { FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'

import { TrustScreen } from '~/components/trust-screen'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { Input } from '~/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '~/components/ui/select'
import { type AgentChoice, SIGN_INS } from '~/features/chat/agent-choices'
import {
  type AgentChoiceActions,
  ChoiceIcon,
  ChoiceLine,
  ChoiceProblem,
  SignInWaiting,
  useAgentChoices,
} from '~/features/chat/agent-setup'
import { canSubmitCustomModel, createModelPicker, CUSTOM_MODEL } from '~/features/settings/model-picker-store'
import { createSecretField } from '~/features/settings/secret-field-store'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowActions,
  SettingsRowsSkeleton,
  SettingsValue,
} from '~/features/settings/settings-row'
import { useSaveAgentSettings, type AgentProvider } from '~/hooks/use-agent-settings'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type AgentModelList, type AgentSettings, type SignInId } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

export function AgentSection() {
  const settings = useQuery({ queryKey: queryKeys.settings, queryFn: client.settings.get })
  const save = useSaveAgentSettings()
  if (settings.error && !settings.data) {
    return (
      <Empty variant="bordered">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ErrorIcon />
          </EmptyMedia>
          <EmptyTitle>Couldn't load the agent's settings</EmptyTitle>
          <EmptyDescription>{settings.error.message}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" pending={settings.isFetching} onClick={() => void settings.refetch()}>
            Retry
          </Button>
        </EmptyContent>
      </Empty>
    )
  }
  const current = settings.data?.providers.find((p) => p.id === settings.data?.provider)
  if (!settings.data || !current) {
    return (
      <SettingsGroup title="Model">
        <SettingsRowsSkeleton rows={2} control="field" />
      </SettingsGroup>
    )
  }

  if (settings.data.runsOn !== 'apiKey') {
    return (
      <>
        <WaysGroup runsOn={settings.data.runsOn} />
        <SettingsGroup
          title="Model"
          note={`Turns use your ${SIGN_INS[settings.data.runsOn].plan} plan. Stop using leaves it signed in on this computer.`}
        >
          <ModelRow
            key={current.id}
            provider={current}
            signIn={settings.data.runsOn}
            model={settings.data.model}
            onChange={(model) => save.mutate({ model })}
          />
        </SettingsGroup>
      </>
    )
  }

  return (
    <>
      <WaysGroup runsOn="apiKey" />
      <SettingsGroup
        title="Model"
        note="Explores your data and builds models and dashboards using your API key."
      >
        <SettingsRow title="Provider" description="Who runs the model the agent talks to.">
          <Select
            items={settings.data.providers.map((p) => ({ value: p.id, label: p.label }))}
            value={settings.data.provider}
            onValueChange={(value) => value && save.mutate({ provider: value })}
          >
            <SelectTrigger aria-label="Provider" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {settings.data.providers.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        <ModelRow
          key={current.id}
          provider={current}
          model={settings.data.model}
          onChange={(model) => save.mutate({ model })}
        />
      </SettingsGroup>

      <SettingsGroup
        title="API key"
        note={`Stored in your keychain. Schemas and query results go to ${current.label}; your database stays local.`}
      >
        <ApiKeyRow
          key={current.id}
          provider={current}
          saving={save.isPending}
          error={save.error?.message}
          onSave={(apiKey) => save.mutateAsync({ apiKey })}
        />
      </SettingsGroup>
    </>
  )
}

function WaysGroup({ runsOn }: { runsOn: AgentSettings['runsOn'] }) {
  const save = useSaveAgentSettings()
  const actions = useAgentChoices(runsOn, () => save.mutate({ runsOn: 'apiKey' }))
  if (actions.choices.length === 1) return null

  return (
    <SettingsGroup title="How the agent runs" note="Only one is used at a time.">
      {actions.choices.map((choice) => {
        const { progress } = choice
        const running = choice.busy || actions.starting(choice)
        const below = progress.kind === 'failed' || progress.kind === 'without_plan'
        return (
          <div key={choice.id}>
            <SettingsRow
              title={
                <span className="flex items-center gap-2">
                  <ChoiceIcon choice={choice} />
                  {choice.label}
                </span>
              }
              description={<ChoiceLine choice={choice} running={running} />}
            >
              <WayAction
                choice={choice}
                busy={running || actions.blocked(choice) || save.isPending}
                onPick={() => actions.pick(choice)}
                onStop={() => save.mutate({ runsOn: 'apiKey' })}
                actions={actions}
              />
            </SettingsRow>
            {below && (
              <div className="px-6 pb-4">
                <ChoiceProblem choice={choice} actions={actions} />
              </div>
            )}
          </div>
        )
      })}
    </SettingsGroup>
  )
}

interface WayActionProps {
  choice: AgentChoice
  busy: boolean
  onPick: () => void
  onStop: () => void
  actions: AgentChoiceActions
}

function WayAction({ choice, busy, onPick, onStop, actions }: WayActionProps) {
  if (choice.progress.kind === 'signing_in') {
    return (
      <SettingsRowActions>
        <SignInWaiting choice={choice} actions={actions} size="default" />
      </SettingsRowActions>
    )
  }
  if (!choice.inUse) {
    return (
      <Button variant="outline" disabled={busy} onClick={onPick}>
        Use
      </Button>
    )
  }
  if (choice.id === 'apiKey') return <SettingsValue>In use</SettingsValue>
  return (
    <SettingsRowActions>
      <Button variant="outline" disabled={busy} onClick={onStop}>
        Stop using
      </Button>
      {choice.progress.kind === 'signed_out' && (
        <Button disabled={busy} onClick={onPick}>
          Sign in
        </Button>
      )}
    </SettingsRowActions>
  )
}

function modelListNote(provider: AgentProvider, error: string | undefined, signIn?: SignInId) {
  if (signIn) {
    const { cli, plan } = SIGN_INS[signIn]
    if (error) return `Couldn't load ${cli}'s model list (${error}), so these are common models.`
    return `What ${cli} offers your ${plan} plan.`
  }
  if (error) return `Couldn't load ${provider.label}'s model list (${error}), so these are common models.`
  if (provider.hasApiKey) return `What ${provider.label} offers your key.`
  return 'Save your API key to see every model your account can use.'
}

function ModelRow({
  provider,
  signIn,
  model,
  onChange,
}: {
  provider: AgentProvider
  signIn?: SignInId
  model: string
  onChange: (model: string) => void
}) {
  const pickerStore = useLocalStore(createModelPicker)
  const picker = useStore(pickerStore)
  const list = useQuery({
    queryKey: queryKeys.agentModels.one(provider.id, provider.hasApiKey, signIn ?? 'apiKey'),
    queryFn: () => client.settings.models(provider.id),
    placeholderData: { provider: provider.id, models: provider.models, source: 'default' } as AgentModelList,
    staleTime: 60_000,
  })
  const listed = list.data?.models ?? provider.models
  const options = listed.some((m) => m.id === model) ? listed : [{ id: model, label: model }, ...listed]
  const error = (list.isPlaceholderData ? undefined : (list.data?.error ?? list.error?.message))
    ?.split(/(?<=\.)\s/)[0]
    ?.replace(/\.$/, '')
  const description = modelListNote(provider, error, signIn)

  function saveCustom(event: FormEvent) {
    event.preventDefault()
    pickerStore.submitCustom(onChange)
  }

  return (
    <SettingsRow title="Model" description={description}>
      <Select
        items={[
          ...options.map((m) => ({ value: m.id, label: m.label })),
          { value: CUSTOM_MODEL, label: 'Custom…' },
        ]}
        value={picker.kind === 'custom' ? CUSTOM_MODEL : model}
        onValueChange={(value) => {
          if (typeof value === 'string') pickerStore.choose(value, onChange)
        }}
      >
        <SelectTrigger aria-label="Model" className="w-64">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((m) => (
            <SelectItem key={m.id} value={m.id}>
              {m.label}
              {m.label !== m.id && <span className="text-muted-foreground">{m.id}</span>}
            </SelectItem>
          ))}
          <SelectSeparator />
          <SelectItem value={CUSTOM_MODEL}>Custom…</SelectItem>
        </SelectContent>
      </Select>
      {picker.kind === 'custom' && (
        <form className="flex w-64 gap-2" onSubmit={saveCustom}>
          <Input
            aria-label="Model ID"
            autoFocus
            placeholder={`Model ID, e.g. ${provider.defaultModel}`}
            value={picker.draft}
            onChange={(event) => pickerStore.editDraft(event.target.value)}
          />
          <Button type="submit" disabled={!canSubmitCustomModel(picker)}>
            Use
          </Button>
        </form>
      )}
    </SettingsRow>
  )
}

function keyNote(provider: AgentProvider, error: string | undefined) {
  if (error) return <span className="text-destructive-foreground">{error}</span>
  if (provider.hasApiKey) return 'Key saved. Enter a new one to replace it.'
  return 'Required for the agent to run.'
}

export function ApiKeyRow({
  provider,
  saving,
  error,
  onSave,
}: {
  provider: AgentProvider
  saving: boolean
  error: string | undefined
  onSave: (apiKey: string) => Promise<unknown>
}) {
  const field = useLocalStore(createSecretField)
  const apiKey = useStore(field)

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!apiKey.trim()) return
    field.submit(apiKey, onSave)
  }

  return (
    <SettingsRow title={`${provider.label} API key`} description={keyNote(provider, error)}>
      <TrustScreen kind="agent-api-key" />
      <form className="flex w-80 gap-2" onSubmit={submit}>
        <Input
          type="password"
          aria-label={`${provider.label} API key`}
          placeholder={provider.hasApiKey ? '••••••••••••' : 'Paste your key'}
          value={apiKey}
          onChange={(event) => field.edit(event.target.value)}
        />
        <Button type="submit" pending={saving} disabled={!apiKey.trim()}>
          Save
        </Button>
      </form>
    </SettingsRow>
  )
}
