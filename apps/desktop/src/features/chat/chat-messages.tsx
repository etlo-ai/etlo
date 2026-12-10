import { ErrorIcon } from '~/components/icons'
import type { ChatStatus } from 'ai'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { AgentIcon } from '~/components/agent-icon'
import { PageTitle } from '~/components/page-title'
import { Alert, AlertAction, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { ItemButton } from '~/components/ui/item'
import { Message, MessageContent } from '~/components/ui/message'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
} from '~/components/ui/message-scroller'
import { ChatMessage } from '~/features/chat/chat-message'
import type { ChatSuggestion } from '~/features/chat/chat-prompt'
import { PendingTrace } from '~/features/chat/chat-steps'
import { FloatingEmptyState } from '~/features/chat/floating-chat-chrome'
import { PAGE_COLUMN, PAGE_TYPE } from '~/features/chat/page-column'
import { client, type AgentUIMessage } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'

type TurnFailure = NonNullable<AgentUIMessage['metadata']>['failure']

function FailureAction({ failure, onUseApiKey }: { failure: TurnFailure; onUseApiKey: () => void }) {
  const queryClient = useQueryClient()
  const settings = useQuery({ queryKey: queryKeys.settings, queryFn: client.settings.get })
  const signIn = useMutation({
    mutationFn: client.signIns.signIn,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.agentSetup }),
    onError: (error) => reportError(error, 'sign in again'),
  })
  if (failure === 'usage_limit') {
    return (
      <Button variant="ghost" size="sm" onClick={onUseApiKey}>
        Use an API key
      </Button>
    )
  }
  const runsOn = settings.data?.runsOn
  if (failure !== 'signed_out' || runsOn === undefined || runsOn === 'apiKey') return null
  return (
    <Button variant="ghost" size="sm" pending={signIn.isPending} onClick={() => signIn.mutate(runsOn)}>
      Sign in again
    </Button>
  )
}

function DockedEmptyState({
  editingInChat,
  suggestions,
  onSend,
}: {
  editingInChat: boolean
  suggestions: ChatSuggestion[]
  onSend: (text: string) => void
}) {
  return (
    <Empty className="h-full pb-(--composer-height)">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <AgentIcon />
        </EmptyMedia>
        <EmptyTitle>{editingInChat ? 'What should change?' : 'What do you want to know?'}</EmptyTitle>
        <EmptyDescription>
          {editingInChat
            ? 'Ask for a change and it lands in your draft, outlined on the dashboard, to keep or undo. Select a block first to talk about just that one.'
            : 'Ask a question about your data, or describe a chart or dashboard to build.'}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="items-stretch">
        {suggestions.map((suggestion) => (
          <ItemButton
            key={suggestion.text}
            variant="outline"
            size="sm"
            onClick={() => onSend(suggestion.text)}
          >
            {suggestion.text}
          </ItemButton>
        ))}
      </EmptyContent>
    </Empty>
  )
}

function shouldHideEmptyFailed(
  message: AgentUIMessage,
  last: boolean,
  turnError: string | undefined,
): boolean {
  return last && turnError !== undefined && message.role === 'assistant' && message.parts.length === 0
}

function MessageItems({
  messages,
  busy,
  turnError,
  floating,
  onOpenDashboard,
}: {
  messages: AgentUIMessage[]
  busy: boolean
  turnError: string | undefined
  floating: boolean
  onOpenDashboard: (id: string) => void
}) {
  const lastMessage = messages.at(-1)
  return (
    <>
      {messages.map((message) => {
        const last = message === lastMessage
        if (shouldHideEmptyFailed(message, last, turnError)) return null
        return (
          <ChatMessage
            key={message.id}
            message={message}
            streaming={busy && last}
            floating={floating}
            onOpenDashboard={onOpenDashboard}
          />
        )
      })}
    </>
  )
}

interface ChatMessagesProps {
  messages: AgentUIMessage[]
  status: ChatStatus
  busy: boolean
  turnError: string | undefined
  page: boolean
  floating: boolean
  editingInChat: boolean
  dashboardId: string | undefined
  suggestions: ChatSuggestion[]
  onSend: (text: string) => void
  onOpenDashboard: (id: string) => void
  onUseApiKey: () => void
  onRetry: () => void
}

function EmptyThread({
  page,
  floating,
  editingInChat,
  dashboardId,
  suggestions,
  onSend,
}: {
  page: boolean
  floating: boolean
  editingInChat: boolean
  dashboardId: string | undefined
  suggestions: ChatSuggestion[]
  onSend: (text: string) => void
}) {
  if (page) {
    return (
      <div className="flex justify-center text-center">
        <PageTitle>What do you want to know?</PageTitle>
      </div>
    )
  }
  if (floating) return <FloatingEmptyState dashboardId={dashboardId} onSend={onSend} />
  return <DockedEmptyState editingInChat={editingInChat} suggestions={suggestions} onSend={onSend} />
}

function TurnErrorBanner({
  error,
  failure,
  onUseApiKey,
  onRetry,
}: {
  error: string
  failure: TurnFailure
  onUseApiKey: () => void
  onRetry: () => void
}) {
  return (
    <Alert variant="destructive" role="alert">
      <ErrorIcon />
      <AlertDescription>{error}</AlertDescription>
      <AlertAction>
        <FailureAction failure={failure} onUseApiKey={onUseApiKey} />
        <Button variant="ghost" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </AlertAction>
    </Alert>
  )
}

function PendingReplyItem({
  status,
  lastMessage,
  floating,
}: {
  status: ChatStatus
  lastMessage: AgentUIMessage | undefined
  floating: boolean
}) {
  // AI SDK: the reply's message can arrive while the status is still 'submitted'.
  if (status !== 'submitted' || lastMessage?.role === 'assistant') return null
  return (
    <MessageScrollerItem>
      <Message>
        <MessageContent className={floating ? 'gap-2' : 'gap-3'}>
          <PendingTrace />
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  )
}

function scrollerContentClass(floating: boolean, page: boolean) {
  return cn(
    floating ? 'gap-4 p-4' : 'gap-6 px-4 pt-4 pb-[calc(var(--composer-height)+1rem)]',
    page && [PAGE_COLUMN, PAGE_TYPE],
  )
}

export function ChatMessages({
  messages,
  status,
  busy,
  turnError,
  page,
  floating,
  editingInChat,
  dashboardId,
  suggestions,
  onSend,
  onOpenDashboard,
  onUseApiKey,
  onRetry,
}: ChatMessagesProps) {
  if (messages.length === 0) {
    return (
      <EmptyThread
        page={page}
        floating={floating}
        editingInChat={editingInChat}
        dashboardId={dashboardId}
        suggestions={suggestions}
        onSend={onSend}
      />
    )
  }

  const lastMessage = messages.at(-1)

  return (
    <MessageScroller>
      <MessageScrollerViewport>
        <MessageScrollerContent aria-busy={busy} className={scrollerContentClass(floating, page)}>
          <MessageItems
            messages={messages}
            busy={busy}
            turnError={turnError}
            floating={floating}
            onOpenDashboard={onOpenDashboard}
          />
          <PendingReplyItem status={status} lastMessage={lastMessage} floating={floating} />
          {turnError && (
            <TurnErrorBanner
              error={turnError}
              failure={lastMessage?.metadata?.failure}
              onUseApiKey={onUseApiKey}
              onRetry={onRetry}
            />
          )}
        </MessageScrollerContent>
      </MessageScrollerViewport>
      <MessageScrollerButton
        className={
          floating
            ? 'data-[direction=end]:bottom-3'
            : 'data-[direction=end]:bottom-[calc(var(--composer-height)+0.5rem)]'
        }
      />
    </MessageScroller>
  )
}
