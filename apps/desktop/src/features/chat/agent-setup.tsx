import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'
import { ErrorIcon, KeyIcon } from '~/components/icons'
import { PageTitle } from '~/components/page-title'
import { ProviderLogo } from '~/components/provider-logo'
import { Alert, AlertAction, AlertDescription } from '~/components/ui/alert'
import { Button, buttonVariants } from '~/components/ui/button'
import { ItemButton, ItemContent } from '~/components/ui/item'
import { Card } from '~/components/ui/card'
import { Progress } from '~/components/ui/progress'
import { Spinner } from '~/components/ui/spinner'
import { agentChoices, type AgentChoice, SIGN_INS, setupPollInterval } from '~/features/chat/agent-choices'
import { PAGE_COLUMN, PAGE_TYPE } from '~/features/chat/page-column'
import { cacheSignInAnswer, hearSetupStatus, setupStatusQuery } from '~/features/chat/setup-status'
import {
  choiceBlocked,
  choiceStarting,
  signInStepsReducer,
  signInUnderWay,
  startSignInSteps,
} from '~/features/chat/sign-in-steps-reducer'
import { useEffectStore, useSelector } from '~/lib/effect-store'
import { client, type AgentSetup as SetupStatus, type SignInId, type SignInStatus } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'

const SIGN_IN_START_KEY = ['agent-sign-in-start'] as const

export function useAgentChoices(runsOn: AgentChoice['id'] | undefined, onUseApiKey: () => void) {
  const queryClient = useQueryClient()
  const setup = useQuery({
    ...setupStatusQuery,
    refetchInterval: (query) => setupPollInterval(query.state.data),
    refetchOnWindowFocus: 'always',
  })
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentSetup })
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings })
  }
  const cacheAnswer = (answer: SignInStatus) => cacheSignInAnswer(queryClient, answer)
  const signIn = useMutation({
    mutationKey: SIGN_IN_START_KEY,
    mutationFn: client.signIns.signIn,
    onSuccess: cacheAnswer,
    onError: (error) => reportError(error, 'set up the agent'),
  })
  const withPlan = useMutation({
    mutationKey: SIGN_IN_START_KEY,
    mutationFn: client.signIns.signInWithPlan,
    onSuccess: cacheAnswer,
    onError: (error) => reportError(error, 'sign in with your plan'),
  })
  const cancelSignIn = useMutation({
    mutationFn: client.signIns.cancel,
    onSuccess: refresh,
    onError: (error) => reportError(error, 'cancel the sign-in'),
  })
  const stepsStore = useEffectStore(
    signInStepsReducer,
    (exec) => startSignInSteps(queryClient.getQueryData<SetupStatus>(queryKeys.agentSetup), exec),
    {
      'hear-setup-status': (_state, _effect, dispatch) =>
        hearSetupStatus(queryClient, (heard) => dispatch({ type: 'setup-status-heard', setup: heard })),
      'use-api-key': () => {
        onUseApiKey()
      },
      'start-sign-in': (_state, { id }, dispatch) => {
        signIn.mutate(id, { onSuccess: (answer) => dispatch({ type: 'sign-in-started', answer }) })
      },
      'start-plan-sign-in': (_state, { id }, dispatch) => {
        withPlan.mutate(id, { onSuccess: (answer) => dispatch({ type: 'sign-in-started', answer }) })
      },
      'refetch-settings': (_state, effect, dispatch) => {
        void queryClient
          .invalidateQueries({ queryKey: queryKeys.settings })
          .finally(() => dispatch({ type: 'settings-came-back', fetch: effect.fetch }))
      },
    },
  )
  const { dispatch: report } = stepsStore
  const underWay = useSelector(stepsStore, signInUnderWay)
  const pendingStarts = useMutationState({
    filters: { mutationKey: SIGN_IN_START_KEY, status: 'pending' },
    select: (mutation) => mutation.state.variables as SignInId | undefined,
  })
  const startCalls = [signIn, withPlan, ...pendingStarts.map((variables) => ({ isPending: true, variables }))]
  const choices = agentChoices(setup.data, runsOn)
  const anyBusy = choices.some((choice) => choice.busy)
  return {
    choices,
    pick: (choice: AgentChoice) => report({ type: 'choice-picked', id: choice.id }),
    signInWithPlan: (choice: AgentChoice) => {
      if (choice.id !== 'apiKey') report({ type: 'plan-sign-in-picked', id: choice.id })
    },
    cancel: (choice: AgentChoice) => {
      if (choice.id !== 'apiKey') cancelSignIn.mutate(choice.id)
    },
    starting: (choice: AgentChoice) => choiceStarting(choice.id, underWay, startCalls),
    blocked: (choice: AgentChoice) =>
      choiceBlocked(choice.id, underWay, startCalls) || (choice.id !== 'apiKey' && anyBusy),
    cancelling: (choice: AgentChoice) => cancelSignIn.isPending && cancelSignIn.variables === choice.id,
  }
}

export type AgentChoiceActions = ReturnType<typeof useAgentChoices>

interface AgentSetupProps {
  onUseApiKey: () => void
  runsOn?: AgentChoice['id']
  page: boolean
}

export function AgentSetup({ onUseApiKey, runsOn, page }: AgentSetupProps) {
  const actions = useAgentChoices(runsOn, onUseApiKey)
  const heading = actions.choices.length > 1 ? 'Pick an AI to get started' : 'Add an API key to get started'
  return (
    <div className="enter-stagger flex h-full flex-col items-center justify-center gap-6 overflow-y-auto px-4 pb-[8vh]">
      <div className="flex justify-center text-center">
        <PageTitle>{heading}</PageTitle>
      </div>
      <div className={cn('@container w-full', page ? [PAGE_COLUMN, PAGE_TYPE] : 'max-w-sm')}>
        <ul className="grid grid-cols-1 gap-3 @lg:grid-cols-3">
          {actions.choices.map((choice) => (
            <li key={choice.id} className="flex">
              <ChoiceCard choice={choice} actions={actions} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

const API_KEY_DETAIL = 'Anthropic or OpenAI key'

function lineText(choice: AgentChoice, brief: boolean) {
  const { progress } = choice
  switch (progress.kind) {
    case 'downloading':
    case 'checking':
    case 'signing_in':
      return progress.text
    case 'ready':
      return brief ? progress.brief : progress.text
    case 'idle':
    case 'signed_out':
    case 'without_plan':
    case 'failed':
    default:
      return choice.plans ?? API_KEY_DETAIL
  }
}

// HTML: a button can't hold another button or a link, so the footer, which holds them, sits outside the card's button.
function ChoiceCard({ choice, actions }: { choice: AgentChoice; actions: AgentChoiceActions }) {
  const running = choice.busy || actions.starting(choice)
  const disabled = running || actions.blocked(choice)
  return (
    <Card className="w-full gap-0 py-0">
      <ItemButton
        className="flex-1 flex-col items-start gap-4 rounded-none p-4"
        disabled={disabled}
        onClick={() => actions.pick(choice)}
      >
        <span className="bg-muted text-foreground flex size-10 items-center justify-center rounded-lg">
          <ChoiceIcon choice={choice} className="size-5" />
        </span>
        <ItemContent className="w-full flex-none">
          <span className="font-medium">{choice.label}</span>
          <ChoiceLine choice={choice} running={running} brief className="text-xs" />
        </ItemContent>
      </ItemButton>
      <CardFooter choice={choice} actions={actions} />
    </Card>
  )
}

function CardFooter({ choice, actions }: { choice: AgentChoice; actions: AgentChoiceActions }) {
  const { progress } = choice
  if (progress.kind === 'downloading') {
    return (
      <div className="px-4 pb-4">
        <Progress value={progress.percent} aria-label={`${choice.label}: ${progress.text}`} />
      </div>
    )
  }
  if (progress.kind === 'signing_in') {
    return (
      <div className="flex justify-end gap-2 px-2 pb-2">
        <SignInWaiting choice={choice} actions={actions} size="sm" />
      </div>
    )
  }
  if (progress.kind === 'without_plan' || progress.kind === 'failed') {
    return (
      <div className="px-4 pb-4 text-left">
        <ChoiceProblem choice={choice} actions={actions} />
      </div>
    )
  }
  return null
}

interface ChoiceLineProps {
  choice: AgentChoice
  running: boolean
  brief?: boolean
  className?: string
}

export function ChoiceLine({ choice, running, brief = false, className }: ChoiceLineProps) {
  return (
    <span className={cn('text-muted-foreground flex min-w-0 items-center gap-1.5', className)}>
      {running && <Spinner className="size-3 shrink-0" />}
      <span className="truncate">{lineText(choice, brief)}</span>
    </span>
  )
}

export function ChoiceIcon({ choice, className }: { choice: AgentChoice; className?: string }) {
  if (choice.id === 'apiKey') {
    return <KeyIcon data-icon="inline-start" className={cn('size-3.5', className)} />
  }
  return (
    <ProviderLogo
      provider={SIGN_INS[choice.id].logo}
      data-icon="inline-start"
      className={cn('size-3.5', className)}
    />
  )
}

interface ChoiceActionsProps {
  choice: AgentChoice
  actions: AgentChoiceActions
}

export function SignInWaiting({ choice, actions, size }: ChoiceActionsProps & { size: 'default' | 'sm' }) {
  const { progress } = choice
  if (progress.kind !== 'signing_in') return null
  return (
    <>
      {progress.link && (
        <a
          href={progress.link}
          target="_blank"
          rel="noreferrer"
          className={buttonVariants({ variant: 'ghost', size })}
        >
          Open sign-in page
        </a>
      )}
      <Button
        variant="outline"
        size={size}
        pending={actions.cancelling(choice)}
        onClick={() => actions.cancel(choice)}
      >
        Cancel
      </Button>
    </>
  )
}

export function ChoiceProblem({ choice, actions }: ChoiceActionsProps) {
  const { progress } = choice
  const disabled = actions.starting(choice) || actions.blocked(choice)
  if (progress.kind === 'without_plan') {
    return (
      <Alert variant="muted" role="alert">
        <AlertDescription className="flex flex-col gap-1.5">
          <span>{progress.why}</span>
          <Button
            variant="outline"
            size="sm"
            className="w-fit"
            disabled={disabled}
            onClick={() => actions.signInWithPlan(choice)}
          >
            {progress.action}
          </Button>
          {progress.note && <span>{progress.note}</span>}
        </AlertDescription>
      </Alert>
    )
  }
  if (progress.kind === 'failed') {
    return (
      <Alert variant="destructive" role="alert">
        <ErrorIcon />
        <AlertDescription>{progress.message}</AlertDescription>
        <AlertAction>
          <Button variant="ghost" size="sm" disabled={disabled} onClick={() => actions.pick(choice)}>
            Try again
          </Button>
        </AlertAction>
      </Alert>
    )
  }
  return null
}
