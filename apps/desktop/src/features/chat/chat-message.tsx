import { ErrorIcon } from '~/components/icons'
import { memo } from 'react'
import { isTextUIPart } from 'ai'

import { Alert, AlertDescription } from '~/components/ui/alert'
import { Bubble, BubbleContent } from '~/components/ui/bubble'
import { Message, MessageContent } from '~/components/ui/message'
import { MessageScrollerItem } from '~/components/ui/message-scroller'
import { AssistantParts, StepErrorBoundary } from '~/features/chat/chat-steps'
import { TurnChangesCard } from '~/features/chat/turn-changes-card'
import { EMPTY_REPLY_ERROR } from '~/features/chat/turn-progress'
import type { AgentUIMessage } from '~/lib/engine'

interface ChatMessageProps {
  message: AgentUIMessage
  streaming: boolean
  floating?: boolean
  onOpenDashboard: (id: string) => void
}

function UserMessage({ message, floating }: { message: AgentUIMessage; floating: boolean }) {
  return (
    <MessageScrollerItem messageId={message.id} scrollAnchor>
      <Message align="end">
        <MessageContent>
          <Bubble align="end" variant="message">
            <BubbleContent className={floating ? 'px-3 py-2 text-read' : undefined}>
              {message.parts
                .filter(isTextUIPart)
                .map((part) => part.text)
                .join('')}
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  )
}

export const ChatMessage = memo(function ChatMessage({
  message,
  streaming,
  floating = false,
  onOpenDashboard,
}: ChatMessageProps) {
  if (message.role === 'user') return <UserMessage message={message} floating={floating} />
  const emptyReply = !streaming && message.parts.length === 0
  return (
    <MessageScrollerItem messageId={message.id}>
      <Message>
        <MessageContent className={floating ? 'gap-2' : 'gap-3'}>
          {emptyReply ? (
            <Alert variant="destructive" role="alert">
              <ErrorIcon />
              <AlertDescription>{message.metadata?.error ?? EMPTY_REPLY_ERROR}</AlertDescription>
            </Alert>
          ) : (
            <StepErrorBoundary>
              <AssistantParts parts={message.parts} streaming={streaming} onOpenDashboard={onOpenDashboard} />
            </StepErrorBoundary>
          )}
          {!streaming && <TurnChangesCard message={message} onOpenDashboard={onOpenDashboard} />}
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  )
})
