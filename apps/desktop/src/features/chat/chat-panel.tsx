import { useRef, type CSSProperties } from 'react'
import { Chat, useChat } from '@ai-sdk/react'
import { DefaultChatTransport, type ChatTransport } from 'ai'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { Button } from '~/components/ui/button'
import { ErrorIcon, NewChatIcon } from '~/components/icons'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { ItemButton, ItemMedia } from '~/components/ui/item'
import { MessageScrollerProvider } from '~/components/ui/message-scroller'
import { Skeleton } from '~/components/ui/skeleton'
import { Spinner } from '~/components/ui/spinner'
import { MODAL_SURFACE } from '~/components/ui/surface'
import { toast } from '~/components/ui/toast'
import { AgentSetup } from '~/features/chat/agent-setup'
import { useAgentPanel } from '~/features/chat/setup-status'
import { ChatDraftComposer } from '~/features/chat/chat-composer'
import { ChatContextCard, turnIdsKey } from '~/features/chat/chat-context-card'
import { ChatMessages } from '~/features/chat/chat-messages'
import { chatPlaceholder, chatSuggestions } from '~/features/chat/chat-prompt'
import { createComposerHeight, createFloatingMotion } from '~/features/chat/chat-panel-store'
import { FloatingChatHeader, FloatingResizeHandles } from '~/features/chat/floating-chat-chrome'
import { useFloatingChatSize } from '~/features/chat/use-floating-chat-size'
import { ThreadSwitcher } from '~/features/chat/thread-switcher'
import {
  chatSurfaceOf,
  firstPromptTitle,
  isAnswering,
  reportToChat,
  requestNewChat,
  threadOf,
  useChatThreads,
  useOpenSession,
} from '~/features/chat/chat-threads'
import { selectionOf, sessionKey, type AskedAbout } from '~/features/chat/chat-threads-reducer'
import { sentWith } from '~/features/chat/sent-with'
import { exploreChatStore } from '~/features/explore/explore-chat-store'
import { SendContext } from '~/features/chat/chat-steps'
import { turnErrorMessage } from '~/features/chat/turn-progress'
import { DockedPanelChrome, PanelBody } from '~/features/chat/docked-panel-chrome'
import { usePanelWidth } from '~/features/chat/use-panel-width'
import { readEditorRequest, useEditorTarget } from '~/features/shell/editor-column'
import { useShell } from '~/features/shell/shell'
import { chatCovered, editorTabShown, type AgentPanelState } from '~/features/shell/shell-reducer'
import { useAgentTurn, type AgentTurn } from '~/hooks/use-agent-turn'
import { useMe, type Me } from '~/lib/auth'
import { useLocalStore, useMount } from '~/lib/effect-store'
import { client, engineHeaders, getEngine, type AgentUIMessage, type EngineInfo } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { themesForAgent } from '~/lib/use-appearance'
import { cn } from '~/lib/cn'
import { FLOATING_TYPE, PAGE_COLUMN, PAGE_TYPE } from '~/features/chat/page-column'

function ownTurn(turn: AgentTurn, me: Me | undefined) {
  if (!me) return true
  return turn.by.id === me.subject.id
}

export interface ChatPage {
  cardOpen: boolean
  onPickDashboard: (id: string | undefined) => void
  onOpenHistory: () => void
  onManageEngines: () => void
}

interface ChatPanelProps {
  dashboardId?: string
  dashboardTitle?: string
  onOpenDashboard: (id: string) => void
  onOpenSettings: () => void
  onOpenFullPage: () => void
  page?: ChatPage
  floatingState?: AgentPanelState
  overlay?: boolean
  editor: ChatPanelEditor
}

interface ChatPanelEditor extends ChatEditing {
  settingsSlot: (element: HTMLDivElement | null) => void
}

interface ChatEditing {
  composerSlot: (element: HTMLDivElement | null) => void
}

function panelMode(page: boolean, floating: boolean, overlay: boolean) {
  if (page) return 'page'
  if (floating) return 'floating'
  return overlay ? 'overlay' : 'beside'
}

export function ChatPanel({
  dashboardId,
  dashboardTitle,
  onOpenDashboard,
  onOpenSettings,
  onOpenFullPage,
  page,
  floatingState,
  overlay = false,
  editor,
}: ChatPanelProps) {
  const { settings, engine, ready } = useAgentPanel()
  const floatingSize = useFloatingChatSize()
  const floatingMotion = useLocalStore(createFloatingMotion)
  useMount(() => () => reportToChat({ type: 'panel-closed' }))
  const onAgentPage = page !== undefined
  const editorTab = useShell((state) => editorTabShown(state, onAgentPage))
  const covered = useShell((state) => chatCovered(state, onAgentPage))
  const shownEditor = editorTab === undefined ? undefined : editor
  const floating = !page && editorTab === undefined && floatingState !== undefined
  const floatingHidden = floating && floatingState !== 'open'
  const beside = !page && !overlay && !floating
  const panelWidth = usePanelWidth(beside)
  const sessionReady = ready && engine.data !== undefined

  let body = null
  if (ready === false) {
    body = (
      <div className={floating ? 'min-h-0 flex-1 overflow-y-auto' : 'contents'}>
        <AgentSetup onUseApiKey={onOpenSettings} runsOn={settings.data?.runsOn} page={page !== undefined} />
      </div>
    )
  } else if (sessionReady) {
    body = (
      <ChatThreads
        page={page}
        floatingState={floating ? floatingState : undefined}
        dashboardId={dashboardId}
        dashboardTitle={dashboardTitle}
        onOpenDashboard={onOpenDashboard}
        onOpenFullPage={onOpenFullPage}
        onUseApiKey={onOpenSettings}
        editing={shownEditor && { composerSlot: shownEditor.composerSlot }}
      />
    )
  }

  // oxlint: react/refs flags every field of an object once one of them is passed as a ref, so they are read out first.
  const settingsSlot = shownEditor?.settingsSlot

  const panelStyle: CSSProperties | undefined = floating
    ? {
        width: `min(${floatingSize.width}px, calc(100% - 24px))`,
        height: `min(${floatingSize.height}px, calc(100% - 70px))`,
      }
    : beside
      ? { width: panelWidth.width }
      : undefined

  return (
    <aside
      ref={floatingMotion.attach(floating, floatingState)}
      data-slot="chat-panel"
      data-mode={panelMode(onAgentPage, floating, overlay)}
      data-floating-chat={floating ? '' : undefined}
      data-state={floating ? floatingState : undefined}
      data-resizing={floating && floatingSize.resizing ? '' : undefined}
      aria-label={floating ? 'Agent chat' : undefined}
      aria-hidden={floatingHidden || undefined}
      inert={floatingHidden}
      className={cn(
        'flex flex-col',
        !floating && !page && 'relative h-full',
        page && 'relative min-h-0 min-w-0 flex-1',
        floating && [
          MODAL_SURFACE,
          'absolute top-[54px] right-3 z-(--z-popup) overflow-hidden',
          floatingSize.resizing && 'select-none',
          FLOATING_TYPE,
        ],
        overlay && !floating && 'bg-card dark:bg-background min-w-0 flex-1',
        beside && 'shrink-0',
      )}
      style={panelStyle}
    >
      {floating && <FloatingResizeHandles />}
      {floating && !sessionReady && (
        <FloatingChatHeader
          activeThreadId={undefined}
          busy={false}
          hasMessages={false}
          onOpenFullPage={onOpenFullPage}
        />
      )}
      {!page && !floating && (
        <DockedPanelChrome beside={beside} panelWidth={panelWidth} editorTab={editorTab} />
      )}
      <PanelBody paned={page !== undefined || beside}>
        {settingsSlot && (
          <div
            ref={settingsSlot}
            className={cn('min-h-0 flex-1 overflow-auto', editorTab !== 'settings' && 'hidden')}
          />
        )}
        <div className={covered ? 'hidden' : 'contents'}>{body}</div>
      </PanelBody>
    </aside>
  )
}

interface ChatThreadsProps {
  page?: ChatPage
  floatingState?: AgentPanelState
  dashboardId?: string
  dashboardTitle?: string
  onOpenDashboard: (id: string) => void
  onOpenFullPage: () => void
  onUseApiKey: () => void
  editing?: ChatEditing
}

// AI SDK: a Chat takes its messages only when it is made, so each selection mounts its own keyed session.
function ChatThreads(props: ChatThreadsProps) {
  const selection = useChatThreads(selectionOf)
  const key = sessionKey(selection)
  if (selection.kind === 'new') {
    return <ChatSession key={key} sessionKey={key} initialMessages={[]} {...props} />
  }
  return <StoredThreadSession key={key} sessionKey={key} id={selection.id} {...props} />
}

interface ChatSessionProps extends ChatThreadsProps {
  sessionKey: string
  threadId?: string
  initialMessages: AgentUIMessage[]
}

function transportTo(engine: EngineInfo) {
  return new DefaultChatTransport<AgentUIMessage>({
    api: `${engine.url}/api/chat`,
    headers: engineHeaders(engine),
    credentials: 'same-origin',
  })
}

const engineTransport: ChatTransport<AgentUIMessage> = {
  sendMessages: async (options) => transportTo(await getEngine()).sendMessages(options),
  reconnectToStream: async (options) => transportTo(await getEngine()).reconnectToStream(options),
}

function useSessionChat(messages: AgentUIMessage[]) {
  const queryClient = useQueryClient()
  return useLocalStore(
    () =>
      new Chat<AgentUIMessage>({
        messages,
        transport: engineTransport,
        onFinish: () =>
          void queryClient.invalidateQueries({
            queryKey: queryKeys.thread.all,
          }),
        onError: () =>
          void queryClient.invalidateQueries({
            queryKey: queryKeys.agentSetup,
          }),
      }),
  )
}

function StoredThreadSession({
  id,
  ...rest
}: Omit<ChatSessionProps, 'threadId' | 'initialMessages'> & { id: string }) {
  const thread = useQuery({
    queryKey: queryKeys.thread.one(id),
    queryFn: () => client.threads.get(id),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  const header =
    rest.floatingState !== undefined ? (
      <FloatingChatHeader
        activeThreadId={id}
        busy={false}
        hasMessages={false}
        onOpenFullPage={rest.onOpenFullPage}
      />
    ) : null

  if (thread.isPending) {
    return (
      <>
        {header}
        <div
          role="status"
          aria-label="Loading chat"
          className={cn('flex flex-1 flex-col gap-4 p-4', rest.page && PAGE_COLUMN)}
        >
          <Skeleton className="h-9 w-2/5 self-end" />
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-4 w-3/5" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </>
    )
  }
  if (thread.isError) {
    return (
      <>
        {header}
        <Empty className="h-full">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ErrorIcon />
            </EmptyMedia>
            <EmptyTitle>Couldn't open this chat</EmptyTitle>
            <EmptyDescription>{thread.error.message}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" onClick={() => reportToChat({ type: 'new-chat-pressed' })}>
              <NewChatIcon data-icon="inline-start" />
              New chat
            </Button>
          </EmptyContent>
        </Empty>
      </>
    )
  }
  return <ChatSession threadId={id} initialMessages={thread.data.messages} {...rest} />
}

function ChatSession({
  sessionKey: key,
  page,
  floatingState,
  dashboardId,
  dashboardTitle,
  onOpenDashboard,
  onOpenFullPage,
  threadId: storedThreadId,
  initialMessages,
  onUseApiKey,
  editing,
}: ChatSessionProps) {
  const floating = floatingState !== undefined
  const uncovered = !useShell((state) => chatCovered(state, page !== undefined))
  const surface = chatSurfaceOf(
    uncovered && (!floating || floatingState === 'open'),
    page !== undefined,
    floating,
  )
  const chat = useSessionChat(initialMessages)
  const { messages, sendMessage, status, stop, error, regenerate } = useChat<AgentUIMessage>({ chat })
  // oxlint: react/refs flags every field of an object once one of them is passed as a ref, so they are read out first.
  const { attachPane, attachComposer } = useLocalStore(createComposerHeight)
  const busy = isAnswering(status)
  const turn = useAgentTurn()
  const me = useMe()
  const othersTurn = turn !== null && !busy && !ownTurn(turn, me.data)
  const threadId = storedThreadId ?? threadOf(messages)
  // oxlint: react/refs flags every field of an object once one of them is passed as a ref, so they are read out first.
  const composerSlot = editing?.composerSlot
  const editingActive = editing !== undefined
  const editorTarget = useEditorTarget(editingActive)
  const body = (about?: AskedAbout) => {
    const themes = themesForAgent()
    const editor = editingActive ? readEditorRequest() : undefined
    const onScreen = { dashboardId, editor, explore: exploreChatStore.getSnapshot() }
    return {
      dashboardId,
      threadId,
      ...sentWith(onScreen, about),
      ...(themes ? { themes } : {}),
    }
  }

  const send = (text: string) => {
    if (!text.trim() || busy || othersTurn) return
    void sendMessage({ text: text.trim() }, { body: body() })
    reportToChat({ type: 'message-sent' })
  }

  const fallbackTitle = firstPromptTitle(messages)
  const assistantCount = messages.filter((m) => m.role === 'assistant').length
  const messageField = useRef<HTMLTextAreaElement>(null)
  useOpenSession(
    key,
    chat,
    surface,
    {
      send: (_state, { text, about }) => {
        if (busy || othersTurn) return
        void sendMessage({ text }, { body: body(about) })
      },
      'focus-composer': () => {
        const field = messageField.current
        field?.focus()
        field?.setSelectionRange(field.value.length, field.value.length)
      },
      'show-toast': (_state, { toast: shown }) => {
        toast({
          title: shown.title,
          description: shown.description,
          type: 'info',
        })
      },
      'stop-answer': () => {
        void stop()
      },
    },
    { threadId, fallbackTitle, generating: busy, assistantCount },
  )

  const placeholder = chatPlaceholder(dashboardId, editorTarget, dashboardTitle)
  const greeting = page !== undefined && messages.length === 0
  const suggestions = chatSuggestions(dashboardId, editorTarget)
  const turnError = turnErrorMessage(messages, busy, error)
  const turnIdsSignature = turnIdsKey(messages)

  const threadBody = (
    <ChatMessages
      messages={messages}
      status={status}
      busy={busy}
      turnError={turnError}
      page={page !== undefined}
      floating={floating}
      editingInChat={editorTarget !== 'none'}
      dashboardId={dashboardId}
      suggestions={suggestions}
      onSend={send}
      onOpenDashboard={onOpenDashboard}
      onUseApiKey={onUseApiKey}
      onRetry={() => void regenerate({ body: body() })}
    />
  )

  const composer = (
    <ChatDraftComposer
      ref={floating ? undefined : attachComposer}
      floating={floating}
      className={cn(
        !floating && !greeting && 'absolute inset-x-0 bottom-0',
        page && PAGE_COLUMN,
        page && PAGE_TYPE,
      )}
      fieldRef={messageField}
      onSend={send}
      onStop={() => void stop()}
      busy={busy}
      disabled={othersTurn}
      placeholder={othersTurn ? `${turn.by.name} is editing…` : placeholder}
      context={composerSlot && <div ref={composerSlot} className="contents" />}
      notice={
        othersTurn ? (
          <span className="flex items-center gap-2" role="status">
            <Spinner aria-hidden className="size-3.5 shrink-0" />
            {turn.by.name} is editing… The agent takes one request at a time in a workspace.
          </span>
        ) : undefined
      }
    />
  )

  return (
    <SendContext.Provider value={send}>
      <MessageScrollerProvider>
        <div className="relative flex min-h-0 flex-1 flex-col">
          {floating && (
            <FloatingChatHeader
              activeThreadId={threadId}
              busy={busy}
              hasMessages={messages.length > 0}
              onOpenFullPage={onOpenFullPage}
            />
          )}
          {!page && !floating && (
            <div className="flex items-center justify-between px-3 pt-2">
              <ThreadSwitcher
                activeId={threadId}
                busy={busy}
                onOpen={(id) => reportToChat({ type: 'thread-picked', id })}
              />
              {messages.length > 0 && (
                <Button variant="ghost" size="sm" disabled={busy} onClick={requestNewChat}>
                  <NewChatIcon data-icon="inline-start" />
                  New chat
                </Button>
              )}
            </div>
          )}
          {floating ? (
            <>
              <div className="relative min-h-0 flex-1 overflow-hidden">{threadBody}</div>
              {composer}
            </>
          ) : (
            <div
              ref={attachPane}
              className={cn(
                'enter-stagger relative min-h-0 flex-1',
                greeting && 'flex flex-col items-center justify-center gap-6 px-4 pb-[8vh]',
              )}
            >
              {threadBody}
              {composer}
              {greeting && (
                <ul className={cn('flex flex-col gap-0.5 px-3', PAGE_COLUMN)}>
                  {suggestions.map(({ text, icon: Icon }) => (
                    <li key={text}>
                      <ItemButton size="list" onClick={() => send(text)}>
                        <ItemMedia className="text-muted-foreground">
                          <Icon />
                        </ItemMedia>
                        <span className="text-muted-foreground truncate">{text}</span>
                      </ItemButton>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {page?.cardOpen && (
            <ChatContextCard
              className="enter-drop absolute top-3 right-4 z-(--z-sticky)"
              dashboardId={dashboardId}
              onPickDashboard={page.onPickDashboard}
              turnIdsKey={turnIdsSignature}
              onOpenHistory={page.onOpenHistory}
              onManageEngines={page.onManageEngines}
            />
          )}
        </div>
      </MessageScrollerProvider>
    </SendContext.Provider>
  )
}
