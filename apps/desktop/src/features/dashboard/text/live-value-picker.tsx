import { useId, useRef, type FocusEvent, type KeyboardEvent } from 'react'
import type { Editor, EditorEvents } from '@tiptap/react'
import { SearchIcon } from 'lucide-react'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { Input } from '~/components/ui/input'
import { MENU_ITEM, MENU_LABEL } from '~/components/ui/menu-item'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { ChangeBadge } from '~/features/dashboard/widgets/change-badge'
import { TOOLBAR, useLiveValueDashboard } from '~/features/dashboard/text/live-value-context'
import { insertLiveValue, liveValuePickerAsked } from '~/features/dashboard/text/live-value-insert'
import {
  liveValueChoices,
  narrowLiveValueChoices,
  type LiveValueChoice,
} from '~/features/dashboard/text/live-value-choices'
import {
  activeLiveValue,
  liveValuePickerReducer,
  pickerShown,
  pickerSpot,
  samePickerShown,
  startLiveValuePicker,
  type PickerFocusMovedTo,
} from '~/features/dashboard/text/live-value-picker-reducer'
import { useNow } from '~/hooks/use-now'
import { useEffectStore, useSelector } from '~/lib/effect-store'
import { cn } from '~/lib/cn'

interface LiveValuePickerProps {
  editor: Editor
  onLeave: () => void
}

const PICKER_WIDTH_PX = 320

function focusMovedTo(editor: Editor, next: EventTarget | null): PickerFocusMovedTo {
  if (next instanceof Node && editor.view.dom.contains(next)) return 'text'
  if (next instanceof Element && next.closest(TOOLBAR) !== null) return 'toolbar'
  return 'elsewhere'
}

export function LiveValuePicker({ editor, onLeave }: LiveValuePickerProps) {
  const origin = useRef<HTMLSpanElement>(null)
  const store = useEffectStore(liveValuePickerReducer, startLiveValuePicker, {
    'watch-editor': (_state, _effect, dispatch) => {
      function onTransaction({ transaction }: EditorEvents['transaction']) {
        const by = liveValuePickerAsked(transaction)
        const spot = origin.current
        if (by === null || spot === null) return
        const { left, top } = spot.getBoundingClientRect()
        const box = { left, top, width: spot.offsetParent?.clientWidth ?? PICKER_WIDTH_PX }
        const caret = editor.view.coordsAtPos(editor.state.selection.to)
        dispatch({ type: 'opened', by, at: pickerSpot(caret, box, PICKER_WIDTH_PX) })
      }
      editor.on('transaction', onTransaction)
      return () => {
        editor.off('transaction', onTransaction)
      }
    },
    insert: (_state, { by, source }) => {
      editor.view.focus()
      insertLiveValue(editor, by, source)
      return undefined
    },
    'focus-text': () => {
      editor.view.focus()
      return undefined
    },
    leave: () => {
      onLeave()
      return undefined
    },
  })
  const state = useSelector(store, pickerShown, samePickerShown)
  return (
    <>
      <span ref={origin} aria-hidden className="absolute top-0 left-0" />
      {state.open && <LiveValuePickerPopover editor={editor} state={state} report={store.dispatch} />}
    </>
  )
}

type OpenPickerState = Extract<ReturnType<typeof pickerShown>, { open: true }>

function LiveValuePickerPopover({
  editor,
  state,
  report,
}: {
  editor: Editor
  state: OpenPickerState
  report: (event: Parameters<typeof liveValuePickerReducer>[1]) => void
}) {
  const list = useId()
  const nowMs = useNow()
  const liveValues = useLiveValueDashboard()

  const groups = narrowLiveValueChoices(liveValueChoices(liveValues, nowMs), state.query)
  const sources = groups.flatMap((group) => group.choices.map((c) => c.source))
  const active = activeLiveValue(state, sources)
  const optionId = (source: string) => `${list}-${sources.indexOf(source)}`

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      report({ type: 'moved', by: event.key === 'ArrowDown' ? 1 : -1, among: sources })
    } else if (event.key === 'Enter') {
      event.preventDefault()
      report({ type: 'entered', among: sources })
    } else if (event.key === 'Escape') {
      event.preventDefault()
      report({ type: 'escaped' })
    }
  }

  function onBlur(event: FocusEvent) {
    report({ type: 'blurred', to: focusMovedTo(editor, event.relatedTarget) })
  }

  return (
    <div
      data-text-toolbar=""
      style={{ top: state.at.top, left: state.at.left, width: PICKER_WIDTH_PX }}
      className={cn(
        POPUP_SURFACE,
        'absolute z-(--z-popup) flex max-w-[calc(100vw-2rem)] flex-col gap-1 p-1.5',
      )}
    >
      <Input
        autoFocus
        role="combobox"
        aria-label="Insert value"
        aria-expanded
        aria-controls={list}
        aria-autocomplete="list"
        aria-activedescendant={active === null ? undefined : optionId(active)}
        placeholder="Find a widget, column or filter"
        value={state.query}
        onChange={(event) => report({ type: 'query-typed', query: event.target.value })}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
      />
      <div
        id={list}
        role="listbox"
        aria-label="Values"
        className="max-h-72 overflow-y-auto overscroll-contain"
      >
        {groups.length === 0 && (
          <Empty size="sm">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <SearchIcon />
              </EmptyMedia>
              <EmptyTitle>No matches</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
        {groups.map((group) => (
          <div key={group.key} role="group" aria-label={group.title} className="py-0.5">
            <div className={cn(MENU_LABEL, 'truncate')}>{group.title}</div>
            {group.note !== null && <p className="text-muted-foreground px-2 pb-1 text-xs">{group.note}</p>}
            {group.choices.map((choice) => (
              <PickerOption
                key={choice.source}
                id={optionId(choice.source)}
                choice={choice}
                active={choice.source === active}
                onPick={() => report({ type: 'picked', source: choice.source })}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

interface PickerOptionProps {
  id: string
  choice: LiveValueChoice
  active: boolean
  onPick: () => void
}

function PickerOption({ id, choice, active, onPick }: PickerOptionProps) {
  const { shown } = choice
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      data-highlighted={active ? '' : undefined}
      ref={active ? (element) => element?.scrollIntoView({ block: 'nearest' }) : undefined}
      onMouseDown={(event) => event.preventDefault()}
      tabIndex={-1}
      onClick={onPick}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onPick()
      }}
      className={cn(MENU_ITEM, 'gap-3 not-data-highlighted:hover:bg-subtle')}
    >
      <span className="min-w-0 flex-1 truncate">
        {choice.label}
        {choice.row !== 'no-row-choice' && <span className="text-muted-foreground"> · {choice.row} row</span>}
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className={cn(
                'max-w-[55%] shrink-0 truncate tabular-nums',
                shown.look === 'no-value' && 'text-muted-foreground',
                shown.look === 'broken' && 'text-destructive-foreground',
              )}
            />
          }
        >
          {shown.look === 'change' ? <ChangeBadge change={shown.change} size="sentence" /> : shown.text}
        </TooltipTrigger>
        <TooltipContent>{shown.hover}</TooltipContent>
      </Tooltip>
    </div>
  )
}
