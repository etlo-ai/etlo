import { BUILT_IN_THEMES, STOCK_THEME } from '@etlo/theme'
import { BackButton } from '~/components/back-button'
import { Button } from '~/components/ui/button'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderLeading,
  PageHeaderSubtitle,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { installSpecimenProofBridge } from '~/features/shell/dev-proof-bridge'
import { SpecimenComponents } from '~/features/specimen/specimen-components'
import { SpecimenDecisions } from '~/features/specimen/specimen-decisions'
import { SpecimenIcons } from '~/features/specimen/specimen-icons'
import { SpecimenPages } from '~/features/specimen/specimen-pages'
import { createSpecimenStore, SPECIMEN_TABS, type SpecimenTab } from '~/features/specimen/specimen-store'
import { cn } from '~/lib/cn'
import { desktop, embedded } from '~/lib/desktop'
import { useLocalStore, useMount, useStore } from '~/lib/effect-store'
import { useKeymap } from '~/lib/keymap'
import { previewTheme } from '~/lib/use-appearance'

const POIMANDRES_THEME = BUILT_IN_THEMES.find((theme) => theme.id === 'poimandres') ?? STOCK_THEME

const trafficLights = Boolean(desktop || embedded)

function leaveSpecimen() {
  window.location.assign(window.location.pathname)
}

function replaceUrl(url: string) {
  window.history.replaceState(null, '', url)
}

function ThemeButtons() {
  return (
    <>
      <Button variant="outline" onClick={() => previewTheme({ theme: STOCK_THEME, appearance: 'light' })}>
        Light
      </Button>
      <Button variant="outline" onClick={() => previewTheme({ theme: STOCK_THEME, appearance: 'dark' })}>
        Dark
      </Button>
      <Button variant="outline" onClick={() => previewTheme({ theme: POIMANDRES_THEME, appearance: 'dark' })}>
        Poimandres
      </Button>
    </>
  )
}

export function SpecimenPage() {
  const specimen = useLocalStore(() => createSpecimenStore(window.location.search, replaceUrl))
  const { tab, scrollTo } = useStore(specimen)

  useMount(() => {
    document.getElementById('boot')?.classList.add('done')
    const uninstall = installSpecimenProofBridge()
    return () => {
      uninstall()
      previewTheme(undefined)
    }
  })

  useKeymap('view', (event, { typing, popupOpen }) => {
    const isBackChord = (event.metaKey || event.ctrlKey) && !event.altKey && event.key === '['
    if (typing || popupOpen || !isBackChord) return false
    leaveSpecimen()
    return true
  })

  return (
    <Tabs
      value={tab}
      onValueChange={(next) => specimen.show(next as SpecimenTab)}
      className="bg-background text-foreground h-svh gap-0"
    >
      <PageHeader width="wide" className={cn('shrink-0', trafficLights && '[-webkit-app-region:drag]')}>
        <PageHeaderLeading hasBack className="[-webkit-app-region:no-drag]">
          {trafficLights && <span aria-hidden className="w-16 shrink-0" />}
          <BackButton to="Etlo" onClick={leaveSpecimen} />
          <PageHeaderTitle>Design system</PageHeaderTitle>
          <PageHeaderSubtitle className="hidden md:inline">
            Ten decisions, the pages they shape, every component
          </PageHeaderSubtitle>
        </PageHeaderLeading>
        <PageHeaderActions className="[-webkit-app-region:no-drag]">
          <ThemeButtons />
        </PageHeaderActions>
      </PageHeader>
      <div className="border-divider shrink-0 border-b">
        <div className="mx-auto flex w-full max-w-5xl items-center px-6 py-3">
          <TabsList variant="bar" aria-label="Design system">
            {SPECIMEN_TABS.map(({ value, label }) => (
              <TabsTrigger key={value} value={value}>
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" data-specimen="scroller">
        <TabsContent value="decisions" data-specimen="decisions">
          <SpecimenDecisions scrollTo={scrollTo} onArrived={specimen.arrived} />
        </TabsContent>
        <TabsContent value="pages" data-specimen="pages">
          <SpecimenPages onOpenDecision={specimen.openDecision} />
        </TabsContent>
        <TabsContent value="components" data-specimen="components">
          <SpecimenComponents />
        </TabsContent>
        <TabsContent value="icons" data-specimen="icons">
          <SpecimenIcons />
        </TabsContent>
      </div>
    </Tabs>
  )
}
