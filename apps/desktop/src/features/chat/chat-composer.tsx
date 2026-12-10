import { type FormEvent, type ReactNode, type Ref } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUpIcon, ChevronDownIcon, SquareIcon } from 'lucide-react'
import { ProviderLogo } from '~/components/provider-logo'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { Textarea } from '~/components/ui/textarea'
import { reportToChat, useChatThreads } from '~/features/chat/chat-threads'
import { draftOf } from '~/features/chat/chat-threads-reducer'
import { useSaveAgentSettings } from '~/hooks/use-agent-settings'
import { client } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'

interface ChatComposerProps {
  ref?: Ref<HTMLFormElement>
  fieldRef?: Ref<HTMLTextAreaElement>
  draft: string
  onDraftChange: (draft: string) => void
  onSend: () => void
  onStop: () => void
  busy: boolean
  disabled: boolean
  placeholder: string
  floating?: boolean
  notice?: ReactNode
  context?: ReactNode
  className?: string
}

function ComposerSubmitButton({
  floating,
  busy,
  canSend,
  onStop,
}: {
  floating: boolean
  busy: boolean
  canSend: boolean
  onStop: () => void
}) {
  const size = floating ? 'icon-sm' : 'icon'
  if (busy) {
    return (
      <Button type="button" size={size} shape="round" aria-label="Stop" tooltip="Stop" onClick={onStop}>
        <SquareIcon className="fill-current" />
      </Button>
    )
  }
  return (
    <Button type="submit" size={size} shape="round" aria-label="Send" tooltip="Send" disabled={!canSend}>
      <ArrowUpIcon />
    </Button>
  )
}

function submitOnEnter(event: React.KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }
}

export type ChatDraftComposerProps = Omit<ChatComposerProps, 'draft' | 'onDraftChange' | 'onSend'> & {
  onSend: (text: string) => void
}

export function ChatDraftComposer({ onSend, ...props }: ChatDraftComposerProps) {
  const draft = useChatThreads(draftOf)
  return (
    <ChatComposer
      {...props}
      draft={draft}
      onDraftChange={(text) => reportToChat({ type: 'draft-typed', text })}
      onSend={() => onSend(draft)}
    />
  )
}

function ChatComposer({
  ref,
  fieldRef,
  draft,
  onDraftChange,
  onSend,
  onStop,
  busy,
  disabled,
  placeholder,
  floating = false,
  notice,
  context,
  className,
}: ChatComposerProps) {
  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    onSend()
  }
  const canSend = Boolean(draft.trim()) && !disabled

  return (
    <form
      ref={ref}
      onSubmit={onSubmit}
      className={cn(floating ? 'shrink-0 p-3 pt-2' : 'pointer-events-none px-3 pb-3', className)}
    >
      <div
        data-slot="chat-composer"
        className={cn(
          'border-input bg-card has-[textarea:focus-visible]:border-input-focus flex flex-col border transition-colors',
          floating ? 'rounded-lg' : 'pointer-events-auto rounded-xl shadow-xs',
        )}
      >
        {notice && (
          <div className={cn('text-muted-foreground pt-3 text-xs', floating ? 'px-3' : 'px-4')}>{notice}</div>
        )}
        {context}
        <Textarea
          ref={fieldRef}
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          placeholder={placeholder}
          disabled={disabled}
          aria-label="Message"
          className={cn(
            'rounded-none border-0 bg-transparent pb-1 dark:bg-transparent',
            floating
              ? 'max-h-40 min-h-13 px-3 pt-3 text-ui/relaxed'
              : 'max-h-60 min-h-12 px-4 pt-3 text-read',
          )}
          onKeyDown={submitOnEnter}
        />
        <div className="flex items-center justify-between gap-2 px-2 pb-2">
          <ModelPicker compact={floating} disabled={busy} />
          <ComposerSubmitButton floating={floating} busy={busy} canSend={canSend} onStop={onStop} />
        </div>
      </div>
    </form>
  )
}

function ModelPickerTrigger({
  providerId,
  label,
  effort,
  compact,
  disabled,
  className,
}: {
  providerId: string
  label: string | undefined
  effort: string
  compact: boolean
  disabled: boolean
  className?: string
}) {
  return (
    <DropdownMenuTrigger
      render={
        <Button
          variant="ghost"
          size={compact ? 'sm' : 'default'}
          className={cn(compact ? 'max-w-48' : 'max-w-60', className)}
          disabled={disabled}
          aria-label="Model"
        />
      }
    >
      <ProviderLogo
        provider={providerId}
        data-icon="inline-start"
        className={cn('size-3.5', !compact && 'me-1')}
      />
      <span className="truncate">{label}</span>
      {!compact && <span className="text-muted-foreground shrink-0 capitalize">{effort}</span>}
      <ChevronDownIcon data-icon="inline-end" />
    </DropdownMenuTrigger>
  )
}

function ModelPicker({
  className,
  compact = false,
  disabled,
}: {
  className?: string
  compact?: boolean
  disabled: boolean
}) {
  const settings = useQuery({ queryKey: queryKeys.settings, queryFn: client.settings.get })
  const save = useSaveAgentSettings()
  if (!settings.data) return null
  const { model, modelLabel, effort, providers, provider: providerId } = settings.data
  const provider = providers.find((p) => p.id === providerId)
  if (!provider) return null
  const listed = provider.models.some((m) => m.id === model)
  const options = listed ? provider.models : [{ id: model, label: modelLabel }, ...provider.models]
  const current = options.find((m) => m.id === model)

  return (
    <DropdownMenu>
      <ModelPickerTrigger
        providerId={providerId}
        label={current?.label}
        effort={effort}
        compact={compact}
        disabled={disabled || save.isPending}
        className={className}
      />
      <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex items-center gap-1.5">
            <ProviderLogo provider={providerId} className="size-3.5" />
            {provider.label}
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={model}
            onValueChange={(value: string) => {
              if (value === model) return
              save.mutate({ model: value }, { onError: (error) => reportError(error, 'change the model') })
            }}
          >
            {options.map((m) => (
              <DropdownMenuRadioItem key={m.id} value={m.id}>
                {m.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
