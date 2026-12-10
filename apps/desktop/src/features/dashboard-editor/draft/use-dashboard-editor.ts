import { startTransition, useId } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from '~/components/ui/toast'
import {
  dashboardEditorReducer,
  draftHeld,
  isStartingOver,
  previewing,
  saveToast,
  selected,
  shownStack,
  startDashboardEditor,
  type DashboardEditorEffect,
  type SaveToast,
  type SaveToastAction,
  type Selection,
  type StackChange,
} from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import {
  canRedo,
  canUndo,
  restoredStack,
  startDraft,
  type AgentMark,
  type ApplyOptions,
  type DashboardFields,
} from '~/features/dashboard-editor/draft/draft'
import { standInWithinEdit } from '~/features/dashboard-editor/draft/draft-query'
import { createDraftSync, createKeptStackWriter } from '~/features/dashboard-editor/draft/draft-sync'
import { editorOpeningStore } from '~/features/dashboard-editor/draft/editor-opening-store'
import type { FilterProblems } from '~/features/dashboard/filters/filter-reading'
import { sharedWith } from '~/features/dashboard/shared-results'
import { applySavedDashboard, staleSave, undoToast } from '~/features/dashboard/saved-dashboard'
import { useAskAgent, usePrefillAgent, type AskAgent } from '~/features/shell/editor-column'
import { editorRequestStore } from '~/features/shell/editor-request-store'
import { reportToShell } from '~/features/shell/shell'
import { onDraftChange } from '~/hooks/draft-changes'
import { useLatestReader } from '~/hooks/use-latest-reader'
import { useMe } from '~/lib/auth'
import { useEffectStore, useLocalStore, useSelector, type Exec } from '~/lib/effect-store'
import type { ReadableStore } from '~/lib/store'
import {
  client,
  type BlockDef,
  type BlockLayout,
  type DashboardData,
  type DashboardDef,
  type DashboardFilter,
  type FilterCapabilities,
  type FilterValues,
  type WidgetData,
  type WidgetDef,
} from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'
import { readStored, writeStored } from '~/lib/storage'

const SEND_DEBOUNCE_MS = 250

interface DashboardEditorOptions {
  id: string
  active: boolean
  filterState: FilterValues
  onExit: () => void
  onFilterDefault: (filterId: string) => void
}

export interface DashboardEditor {
  editorId: string
  definition: DashboardDef | undefined
  filterValues: FilterValues
  widgets: WidgetData[] | undefined
  filterProblems: FilterProblems | undefined
  filterCapabilities: FilterCapabilities | undefined
  running: boolean
  selectionStore: ReadableStore<Selection>
  select: (selection: Selection) => void
  preview: boolean
  setPreview: (preview: boolean) => void
  apply: (next: DashboardDef, options?: ApplyOptions) => void
  updateWidget: (id: string, patch: Partial<WidgetDef>, options?: ApplyOptions) => void
  updateFilter: (id: string, patch: Partial<DashboardFilter>, options?: ApplyOptions) => void
  updateDashboard: (patch: DashboardFields, options?: ApplyOptions) => void
  prefillAgent: (text: string) => void
  updateLayout: (layout: BlockLayout[]) => void
  updateText: (id: string, markdown: string) => void
  addBlock: (block: BlockDef) => void
  duplicateBlock: (id: string) => void
  removeBlock: (id: string) => void
  canUndo: boolean
  canRedo: boolean
  undo: () => void
  redo: () => void
  done: () => void
  discard: () => void
  busy: boolean
  saving: boolean
  agentChange: AgentMark | undefined
  keepAgent: () => void
  undoAgent: () => void
  askAgent: AskAgent
  stopEditing: () => void
}

export function useDashboardEditor({
  id,
  active,
  filterState,
  onExit,
  onFilterDefault,
}: DashboardEditorOptions): DashboardEditor {
  const editorId = useId()
  const queryClient = useQueryClient()
  const prefillAgent = usePrefillAgent()
  const askAgent = useAskAgent()
  const draftQuery = {
    queryKey: queryKeys.dashboard.draft.data(id, filterState),
    queryFn: async () =>
      sharedWith(
        await client.drafts.get(id, filterState),
        queryClient.getQueryData<DashboardData>(queryKeys.dashboard.data(id, filterState)),
      ),
  }
  const draft = useQuery({ ...draftQuery, enabled: active, placeholderData: standInWithinEdit(queryClient) })
  const keptKey = `${KEPT_STACK_KEY}${id}`
  const sync = useLocalStore(() =>
    createDraftSync({
      delayMs: SEND_DEBOUNCE_MS,
      onError: (error) => reportError(error, 'update the draft'),
    }),
  )
  const keptStack = useLocalStore(() =>
    createKeptStackWriter({
      delayMs: SEND_DEBOUNCE_MS,
      write: (value) => writeStored(keptKey, value),
    }),
  )
  const me = useMe()
  const writeDraft = (definition: DashboardDef) =>
    client.drafts
      .replace(id, definition, draft.data?.head ?? undefined)
      .then(() => queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.draft.all(id) }))

  const start = (exec: Exec<DashboardEditorEffect>) =>
    startDashboardEditor(exec, editorOpeningStore.waitingFor(id))
  const store = useEffectStore(dashboardEditorReducer, start, {
    'watch-editor': (_state, _effect, dispatch) => {
      const stopDraftChanges = onDraftChange((change) => dispatch({ type: 'draft-change-heard', change }))
      const stopSelection = store.subscribe(() => {
        const next = selected(store.getSnapshot())
        editorRequestStore.setSelected(next.kind === 'block' ? next.id : undefined)
      })
      return () => {
        stopDraftChanges()
        stopSelection()
        sync.dispose()
        keptStack.cancel()
      }
    },
    'fetch-agent-change': (_state, { change }, dispatch) => {
      const before = stack?.current
      if (!active || change.dashboardId !== id || change.by !== me.data?.subject.id || !before) return
      sync.cancel()
      void queryClient.fetchQuery({ ...draftQuery, staleTime: 0 }).then(
        (fresh) => {
          const mark = { turnId: change.turnId ?? 'agent', blocks: change.blocks, filters: change.filters }
          dispatch({ type: 'agent-change-arrived', before, dashboard: fresh.dashboard, mark })
        },
        () => {},
      )
    },
    'send-draft': (_state, { definition }) => {
      sync.send(definition, writeDraft)
    },
    'keep-stack': (_state, { stack: next }) => {
      keptStack.schedule(next)
    },
    'clear-filter-value': (_state, { filterId }) => {
      onFilterDefault(filterId)
    },
    'report-preview': (_state, { on }) => {
      reportToShell({ type: on ? 'preview-started' : 'preview-ended' })
    },
    'save-draft': (_state, _effect, dispatch) => {
      done.mutate(undefined, { onSuccess: (answer) => dispatch({ type: 'save-answered', answer }) })
    },
    'discard-draft': (_state, _effect, dispatch) => {
      discard.mutate(undefined, { onSuccess: () => dispatch({ type: 'draft-discarded' }) })
    },
    'start-over': (_state, _effect, dispatch) => {
      sync.cancel()
      keptStack.cancel()
      void (async () => {
        try {
          await sync.flush(writeDraft)
          await client.drafts.discard(id)
          await queryClient.cancelQueries({ queryKey: queryKeys.dashboard.draft.all(id) })
          await queryClient.fetchQuery({ ...draftQuery, staleTime: 0 })
          await queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.one(id) })
          dispatch({ type: 'started-over' })
        } catch (error) {
          dispatch({ type: 'start-over-failed' })
          reportError(error as Error, 'reload the dashboard')
        }
      })()
    },
    leave: (_state, _effect, dispatch) => {
      sync.cancel()
      keptStack.clear()
      // React: a transition renders after the urgent update, so the button answers at once and the canvas redraws for viewing after.
      startTransition(onExit)
      if (!active) dispatch({ type: 'editing-stopped' })
    },
    'forget-draft-results': () => {
      keptStack.cancel()
      queryClient.removeQueries({ queryKey: queryKeys.dashboard.draft.all(id) })
    },
    'report-started-over': () => {
      keptStack.cancel()
      reportToShell({ type: 'draft-started-over', editorId })
    },
  })
  const report = store.dispatch
  const kept = draft.data?.draft ? restoredStack(readStored(keptKey), draft.data.dashboard) : undefined
  const base = kept ?? (draft.data ? startDraft(draft.data.dashboard) : null)
  const stack = useSelector(store, (state) => shownStack(state, base))
  const onServer = draft.data?.draft === true
  const held = useSelector(store, (state) => draftHeld(state, onServer))
  const preview = useSelector(store, previewing)
  const startingOver = useSelector(store, isStartingOver)

  const toastActions = {
    'start-over': () => {
      report({ type: 'start-over-pressed' })
    },
  }

  const done = useMutation({
    mutationFn: async () => {
      await sync.flush(writeDraft)
      return held ? client.drafts.save(id) : null
    },
    onSuccess: (answer) => {
      if (answer?.saved) {
        applySavedDashboard(queryClient, id, answer)
        keptStack.clear()
      }
      showSaveToast(saveToast({ answer }), toastActions)
    },
    onError: (error) => showSaveToast(saveToast({ error, stale: staleSave(error) }), toastActions),
  })

  const discard = useMutation({
    mutationFn: async () => {
      sync.cancel()
      await sync.flush(writeDraft)
      if (held) await client.drafts.discard(id)
    },
    onSuccess: () => keptStack.clear(),
    onError: (error) => reportError(error, 'discard the changes'),
  })

  const readBase = useLatestReader(base)
  const selectionStore = useLocalStore<ReadableStore<Selection>>(() => ({
    subscribe: store.subscribe,
    getSnapshot: () => selected(store.getSnapshot()),
  }))
  const actions = useLocalStore(() => createEditorActions(report, readBase))

  return {
    editorId,
    definition: stack?.current,
    filterValues: filterState,
    widgets: draft.data?.widgets,
    filterProblems: draft.data?.filterProblems,
    filterCapabilities: draft.data?.filterCapabilities,
    running: draft.isFetching && draft.data !== undefined,
    selectionStore,
    preview,
    prefillAgent,
    canUndo: stack !== null && canUndo(stack),
    canRedo: stack !== null && canRedo(stack),
    busy: done.isPending || discard.isPending || startingOver,
    saving: done.isPending,
    agentChange: stack?.agent,
    askAgent,
    ...actions,
  }
}

function createEditorActions(
  report: (event: Parameters<typeof dashboardEditorReducer>[1]) => void,
  readBase: () => ReturnType<typeof startDraft> | null,
) {
  const onStack = (change: StackChange) => report({ ...change, base: readBase() })
  return {
    select: (selection: Selection) => report({ type: 'selected', selection }),
    setPreview: (on: boolean) => report({ type: 'preview-switched', on }),
    apply: (definition: DashboardDef, options?: ApplyOptions) =>
      onStack({ type: 'edited', edit: { kind: 'definition', definition }, options }),
    updateWidget: (widgetId: string, patch: Partial<WidgetDef>, options?: ApplyOptions) =>
      onStack({ type: 'edited', edit: { kind: 'widget', id: widgetId, patch }, options }),
    updateFilter: (filterId: string, patch: Partial<DashboardFilter>, options?: ApplyOptions) =>
      onStack({ type: 'edited', edit: { kind: 'filter', id: filterId, patch }, options }),
    updateDashboard: (patch: DashboardFields, options?: ApplyOptions) =>
      onStack({ type: 'edited', edit: { kind: 'dashboard', patch }, options }),
    updateLayout: (layout: BlockLayout[]) => onStack({ type: 'edited', edit: { kind: 'layout', layout } }),
    updateText: (blockId: string, markdown: string) =>
      onStack({ type: 'edited', edit: { kind: 'text', id: blockId, markdown } }),
    addBlock: (block: BlockDef) => onStack({ type: 'block-added', block }),
    duplicateBlock: (blockId: string) => onStack({ type: 'block-duplicated', id: blockId }),
    removeBlock: (blockId: string) => onStack({ type: 'block-removed', id: blockId }),
    undo: () => onStack({ type: 'undo-pressed' }),
    redo: () => onStack({ type: 'redo-pressed' }),
    done: () => report({ type: 'done-pressed' }),
    discard: () => report({ type: 'discard-pressed' }),
    keepAgent: () => onStack({ type: 'agent-change-kept' }),
    undoAgent: () => onStack({ type: 'agent-change-undone' }),
    stopEditing: () => report({ type: 'editing-stopped' }),
  }
}

function showSaveToast(shown: SaveToast | undefined, actions: Record<SaveToastAction, () => void>) {
  if (!shown) return
  switch (shown.type) {
    case 'undo':
      return undoToast(shown.message, shown.commit, shown.undone, shown.warning)
    case 'report':
      return reportError(shown.error, shown.what)
    case 'error': {
      const { action } = shown
      const toastId = toast({
        title: shown.title,
        description: shown.description,
        type: 'error',
        ...(shown.timeout === undefined
          ? {}
          : { duration: shown.timeout === 0 ? Number.POSITIVE_INFINITY : shown.timeout }),
        action: action && {
          label: action.label,
          onAction: () => {
            toast.dismiss(toastId)
            actions[action.does]()
          },
        },
      })
    }
  }
}

const KEPT_STACK_KEY = 'etlo:draft-stack:'
