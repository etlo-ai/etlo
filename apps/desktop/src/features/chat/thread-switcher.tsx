import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2Icon } from 'lucide-react'
import { HistoryIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { ItemButton, ItemContent, ItemDescription } from '~/components/ui/item'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { createThreadSwitcherStore } from '~/features/chat/chat-panel-store'
import { reportToChat, useActiveChatSession, useChatThreads } from '~/features/chat/chat-threads'
import { selectionOf } from '~/features/chat/chat-threads-reducer'
import { useNow } from '~/hooks/use-now'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ThreadSummary } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { timeAgo } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

export function useActiveThreadTitle(explicitId?: string): string | undefined {
  const session = useActiveChatSession()
  const selection = useChatThreads(selectionOf)
  const activeId = explicitId ?? session.threadId ?? (selection.kind === 'thread' ? selection.id : undefined)
  const threads = useQuery({ queryKey: queryKeys.thread.list, queryFn: client.threads.list })
  const storedTitle = activeId
    ? (threads.data?.find((thread) => thread.id === activeId)?.title ?? undefined)
    : undefined
  return storedTitle ?? session.fallbackTitle
}

interface ThreadSwitcherBaseProps {
  activeId: string | undefined
  busy: boolean
  onOpen: (id: string) => void
}

type ThreadSwitcherProps =
  | (ThreadSwitcherBaseProps & { variant?: 'history' })
  | (ThreadSwitcherBaseProps & { variant: 'title'; title: string })

export function ThreadSwitcher(props: ThreadSwitcherProps) {
  const { activeId, busy, onOpen } = props
  const popover = useLocalStore(createThreadSwitcherStore)
  const open = useStore(popover)
  const queryClient = useQueryClient()
  const threads = useQuery({ queryKey: queryKeys.thread.list, queryFn: client.threads.list })
  const remove = useMutation({
    mutationFn: client.threads.delete,
    onSuccess: (_result, id) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.thread.all })
      reportToChat({ type: 'thread-deleted', id })
    },
    onError: (error) => reportError(error, 'delete the chat'),
  })
  const list = threads.data ?? []

  if (list.length === 0) {
    if (props.variant === 'title') {
      return <span className="block truncate text-xs font-medium">{props.title}</span>
    }
    return <span />
  }

  return (
    <Popover open={open} onOpenChange={popover.setOpen}>
      {props.variant === 'title' ? (
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-label="Previous chats"
              className="-ms-3 max-w-full"
            />
          }
        >
          <span className="truncate">{props.title}</span>
        </PopoverTrigger>
      ) : (
        <PopoverTrigger
          render={<Button variant="ghost" size="sm" disabled={busy} aria-label="Previous chats" />}
        >
          <HistoryIcon data-icon="inline-start" />
          History
        </PopoverTrigger>
      )}
      <PopoverContent variant="list" align="start" className="w-80">
        <ThreadList
          list={list}
          activeId={activeId}
          deletingId={remove.isPending ? remove.variables : undefined}
          onPick={(id) => popover.pick(id, activeId, onOpen)}
          onDelete={(id) => remove.mutate(id)}
        />
      </PopoverContent>
    </Popover>
  )
}

interface ThreadListProps {
  list: ThreadSummary[]
  activeId: string | undefined
  deletingId: string | undefined
  onPick: (id: string) => void
  onDelete: (id: string) => void
}

function ThreadList({ list, activeId, deletingId, onPick, onDelete }: ThreadListProps) {
  const now = useNow()
  return (
    <ul className="flex max-h-80 flex-col gap-0.5 overflow-y-auto p-1">
      {list.map((thread) => (
        <ThreadRow
          key={thread.id}
          thread={thread}
          active={thread.id === activeId}
          now={now}
          deleting={deletingId === thread.id}
          onOpen={() => onPick(thread.id)}
          onDelete={() => onDelete(thread.id)}
        />
      ))}
    </ul>
  )
}

interface ThreadRowProps {
  thread: ThreadSummary
  active: boolean
  now: number
  deleting: boolean
  onOpen: () => void
  onDelete: () => void
}

function ThreadRow({ thread, active, now, deleting, onOpen, onDelete }: ThreadRowProps) {
  return (
    <li>
      <ItemButton
        size="sm"
        selected={active}
        aria-current={active || undefined}
        onClick={onOpen}
        trailing={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Delete chat ${thread.title ?? ''}`.trim()}
            tooltip="Delete chat"
            pending={deleting}
            onClick={onDelete}
          >
            <Trash2Icon />
          </Button>
        }
      >
        <ItemContent>
          <span className="truncate">{thread.title ?? 'Untitled chat'}</span>
          <ItemDescription>{timeAgo(thread.updatedAt, now, 'narrow')}</ItemDescription>
        </ItemContent>
      </ItemButton>
    </li>
  )
}
