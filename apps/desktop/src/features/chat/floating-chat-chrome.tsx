import { MinusIcon, XIcon } from 'lucide-react'
import { AgentIcon } from '~/components/agent-icon'
import { Button } from '~/components/ui/button'
import { Shortcut } from '~/components/shortcut'
import { ExpandIcon, NewChatIcon } from '~/components/icons'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { PageHeader } from '~/components/ui/page-header'
import { floatingChatSuggestions } from '~/features/chat/chat-prompt'
import { reportToChat, requestNewChat, useActiveChatSession } from '~/features/chat/chat-threads'
import { ThreadSwitcher, useActiveThreadTitle } from '~/features/chat/thread-switcher'
import {
  floatingResizeHandleProps,
  useCancelFloatingResizeOnUnmount,
} from '~/features/chat/use-floating-chat-size'
import { reportToShell } from '~/features/shell/shell'
import type { AgentPanelState } from '~/features/shell/shell-reducer'

type AgentIndicatorStatus = 'generating' | 'unread'

function AgentStatusDot({ status }: { status: AgentIndicatorStatus }) {
  if (status === 'generating') {
    return (
      <span
        data-floating-chat-status="generating"
        className="relative ms-1.5 flex size-2 shrink-0 items-center justify-center"
      >
        <span className="bg-info/60 absolute inline-flex size-full rounded-full motion-safe:animate-ping" />
        <span className="bg-info relative inline-flex size-1.5 rounded-full" />
      </span>
    )
  }
  return <span data-floating-chat-status="unread" className="bg-info ms-1.5 size-1.5 shrink-0 rounded-full" />
}

function triggerAriaLabel(
  open: boolean,
  minimized: boolean,
  activeTitle: string | undefined,
  status: AgentIndicatorStatus | null,
): string {
  if (open) return 'Hide agent'
  const base = minimized && activeTitle ? `Resume ${activeTitle}` : 'Show agent'
  if (status === 'generating') return `${base} · generating`
  if (status === 'unread') return `${base} · unread`
  return base
}

function indicatorStatus(
  open: boolean,
  session: { generating: boolean; unread: boolean },
): AgentIndicatorStatus | null {
  if (open) return null
  if (session.generating) return 'generating'
  return session.unread ? 'unread' : null
}

export function FloatingAgentTrigger({
  panelState,
  onToggle,
}: {
  panelState: AgentPanelState
  onToggle: () => void
}) {
  const open = panelState === 'open'
  const session = useActiveChatSession()
  const activeTitle = useActiveThreadTitle()
  const minimized = panelState === 'minimized' && activeTitle !== undefined
  const status = indicatorStatus(open, session)
  const label = triggerAriaLabel(open, minimized, activeTitle, status)

  return (
    <Button
      data-floating-chat-trigger=""
      data-minimized={minimized || undefined}
      variant={open ? 'secondary' : 'outline'}
      aria-label={label}
      aria-pressed={open}
      tooltip={
        <>
          {open ? 'Hide agent' : 'Show agent'}
          <Shortcut keys="Mod-J" />
        </>
      }
      onClick={onToggle}
      className="gap-0"
    >
      <span className="flex shrink-0 items-center gap-1.5">
        <AgentIcon />
        Agent
      </span>
      <span data-floating-chat-minimized-label="" aria-hidden={!minimized}>
        <span className="flex items-center">
          <span className="bg-border mx-2 h-3.5 w-px shrink-0" />
          <span className="text-muted-foreground max-w-36 truncate font-normal">{activeTitle ?? ''}</span>
        </span>
      </span>
      {status && <AgentStatusDot status={status} />}
    </Button>
  )
}

export function FloatingResizeHandles() {
  useCancelFloatingResizeOnUnmount()
  return (
    <>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize agent panel width"
        className="absolute inset-y-3 left-0 z-(--z-sticky) w-1.5 cursor-ew-resize touch-none"
        {...floatingResizeHandleProps('left')}
      />
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize agent panel height"
        className="absolute inset-x-3 bottom-0 z-(--z-sticky) h-1.5 cursor-ns-resize touch-none"
        {...floatingResizeHandleProps('bottom')}
      />
      <div
        role="presentation"
        className="absolute bottom-0 left-0 z-(--z-sticky) size-3.5 cursor-nesw-resize touch-none"
        {...floatingResizeHandleProps('bottom-left')}
      />
    </>
  )
}

interface FloatingChatHeaderProps {
  activeThreadId: string | undefined
  busy: boolean
  hasMessages: boolean
  onOpenFullPage: () => void
}

export function FloatingChatHeader({
  activeThreadId,
  busy,
  hasMessages,
  onOpenFullPage,
}: FloatingChatHeaderProps) {
  const title = useActiveThreadTitle(activeThreadId) ?? 'New chat'
  return (
    <PageHeader width="panel" className="shrink-0 flex-nowrap">
      <div className="min-w-0 flex-1">
        <ThreadSwitcher
          variant="title"
          title={title}
          activeId={activeThreadId}
          busy={busy}
          onOpen={(id) => reportToChat({ type: 'thread-picked', id })}
        />
      </div>
      <div className="-me-1 flex shrink-0 items-center gap-0.5">
        {hasMessages && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="New chat"
            tooltip="New chat"
            disabled={busy}
            onClick={requestNewChat}
          >
            <NewChatIcon />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Minimize chat"
          tooltip="Minimize"
          onClick={() =>
            reportToShell({
              type: hasMessages || activeThreadId !== undefined ? 'agent-minimized' : 'agent-closed',
            })
          }
        >
          <MinusIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Open full page"
          tooltip="Open full Agent page"
          onClick={onOpenFullPage}
        >
          <ExpandIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close chat"
          tooltip="Close"
          onClick={() => reportToShell({ type: 'agent-closed' })}
        >
          <XIcon />
        </Button>
      </div>
    </PageHeader>
  )
}

function SubtlePatternBackdrop() {
  return (
    <div
      aria-hidden
      data-floating-chat-pattern=""
      className="pointer-events-none absolute inset-x-0 top-0 h-56 overflow-hidden"
    >
      <svg className="text-border size-full" width="100%" height="100%">
        <defs>
          <pattern id="etlo-agent-grid" width="24" height="24" patternUnits="userSpaceOnUse">
            <path
              d="M9 7.5 L15.5 12 L9 16.5 Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#etlo-agent-grid)" />
      </svg>
    </div>
  )
}

export function FloatingEmptyState({
  dashboardId,
  onSend,
}: {
  dashboardId: string | undefined
  onSend: (text: string) => void
}) {
  const suggestions = floatingChatSuggestions(dashboardId)
  return (
    <div className="relative h-full overflow-y-auto">
      <SubtlePatternBackdrop />
      <Empty className="relative min-h-full">
        <EmptyHeader>
          <EmptyMedia>
            <AgentIcon className="size-6" />
          </EmptyMedia>
          <EmptyTitle>Try Etlo Agent</EmptyTitle>
          <EmptyDescription>Ask anything or tell Etlo what you need</EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row flex-wrap justify-center">
          {suggestions.map(({ label, text, icon: Icon }) => (
            <Button key={label} variant="outline" onClick={() => onSend(text)}>
              <Icon data-icon="inline-start" />
              {label}
            </Button>
          ))}
        </EmptyContent>
      </Empty>
    </div>
  )
}
