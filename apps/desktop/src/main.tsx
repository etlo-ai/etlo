import '~/lib/csp-init'
import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { App } from '~/App'
import { Toaster } from '~/components/ui/toast'
import { DrawnInRowsProvider } from '~/features/dashboard/widgets/chart-animation'
import { useThemeEditor } from '~/features/theme-editor/theme-editor'
import { deferredComponent } from '~/lib/deferred-component'
import { createQueryClient } from '~/lib/query-client'
import { useApplyAppearance } from '~/lib/use-appearance'
import '~/styles/app.css'

const queryClient = createQueryClient()

const ThemeEditorPanel = deferredComponent(() =>
  import('~/features/theme-editor/theme-editor-panel').then((m) => m.ThemeEditorPanel),
)

const SpecimenPage =
  import.meta.env.DEV || import.meta.env.VITE_PROOF_BRIDGE === '1'
    ? lazy(() => import('~/features/specimen/specimen-page').then((m) => ({ default: m.SpecimenPage })))
    : null

function ThemeEditorHost() {
  const state = useThemeEditor()
  if (state.status === 'closed') return null
  return <ThemeEditorPanel />
}

function Root() {
  useApplyAppearance()
  const showSpecimen = SpecimenPage !== null && new URLSearchParams(window.location.search).has('specimen')
  return (
    <QueryClientProvider client={queryClient}>
      {showSpecimen ? (
        <Suspense>
          <SpecimenPage />
        </Suspense>
      ) : (
        <DrawnInRowsProvider>
          <App />
          <ThemeEditorHost />
        </DrawnInRowsProvider>
      )}
      <Toaster />
    </QueryClientProvider>
  )
}

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Missing #root element in index.html')

createRoot(rootElement).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
