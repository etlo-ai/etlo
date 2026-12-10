import { useInsertionEffect, useRef } from 'react'
import { readFilterState } from '~/features/dashboard/dashboard-data'
import {
  createDashboardUrlActions,
  dashboardUrlReducer,
  readEditMode,
  startDashboardUrl,
  urlWithDashboardState,
  urlWithoutDashboard,
} from '~/features/dashboard/dashboard-url-reducer'
import { editorOpeningStore } from '~/features/dashboard-editor/draft/editor-opening-store'
import { editorRequestStore } from '~/features/shell/editor-request-store'
import { useEffectStore, useLocalStore, useMount, useStore } from '~/lib/effect-store'

export function useDashboardUrl(id: string, active = true) {
  const activeRef = useRef(active)
  useInsertionEffect(() => {
    activeRef.current = active
  })

  const store = useEffectStore(
    dashboardUrlReducer,
    (exec) => {
      const editing = readEditMode(window.location.search) || editorOpeningStore.waitingFor(id) !== null
      return startDashboardUrl(id, readFilterState(id), editing, exec)
    },
    {
      'watch-url': () => undefined,
      'replace-url': (_state, effect) => {
        if (!activeRef.current) return undefined
        window.history.replaceState(
          window.history.state,
          '',
          urlWithDashboardState(window.location.href, effect.id, effect.filters, effect.editing),
        )
        return undefined
      },
      'push-url': (_state, effect) => {
        if (!activeRef.current) return undefined
        window.history.pushState(
          window.history.state,
          '',
          urlWithDashboardState(window.location.href, effect.id, effect.filters, effect.editing),
        )
        return undefined
      },
    },
  )

  const actions = useLocalStore(() => createDashboardUrlActions(store))
  const state = useStore(store)
  return {
    filterState: state.filters,
    editMode: state.editing,
    urlStore: store,
    ...actions,
  }
}

export function DashboardUrlSync({
  id,
  store,
}: {
  id: string
  store: ReturnType<typeof useDashboardUrl>['urlStore']
}) {
  useMount(() => {
    const current = store.getSnapshot()
    window.history.replaceState(
      window.history.state,
      '',
      urlWithDashboardState(window.location.href, current.id, current.filters, current.editing),
    )
    editorRequestStore.setFilterValues(current.filters)
    const stopFilters = store.subscribe(() => editorRequestStore.setFilterValues(store.getSnapshot().filters))
    const restore = () => store.dispatch({ type: 'url-popped', filters: readFilterState(id) })
    window.addEventListener('popstate', restore)
    return () => {
      stopFilters()
      window.removeEventListener('popstate', restore)
      window.history.replaceState(window.history.state, '', urlWithoutDashboard(window.location.href))
    }
  })
  return null
}
