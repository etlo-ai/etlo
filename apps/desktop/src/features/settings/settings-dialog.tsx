import { useRef, type KeyboardEvent } from 'react'
import { XIcon } from 'lucide-react'
import { PageBody } from '~/components/page-body'
import { Button } from '~/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '~/components/ui/dialog'
import { PageHeader, PageHeaderActions, PageHeaderTitle } from '~/components/ui/page-header'
import { AboutSection } from '~/features/settings/about-section'
import { AccountSection } from '~/features/settings/account-section'
import { AgentSection } from '~/features/settings/agent-section'
import { AppearanceSection } from '~/features/settings/appearance-section'
import { EngineSection } from '~/features/settings/engine-section'
import { FormattingSection } from '~/features/settings/formatting-section'
import { GeneralSection } from '~/features/settings/general-section'
import { McpServerSection } from '~/features/settings/mcp-server-section'
import { MembersSection } from '~/features/settings/members-section'
import { SharingSection } from '~/features/settings/sharing-section'
import {
  hiddenSettingsSections,
  SETTINGS_GROUPS,
  SettingsNav,
  type SettingsSection,
} from '~/features/settings/settings-nav'
import { createSettingsSearch } from '~/features/settings/settings-search-store'
import { canManageMembers, useMe, useVersion } from '~/lib/auth'
import { desktop } from '~/lib/desktop'
import { useLocalStore, useStore } from '~/lib/effect-store'

interface SettingsDialogProps {
  open: boolean
  section: SettingsSection
  onSelectSection: (section: SettingsSection) => void
  onClose: () => void
  workspacePath: string | undefined
}

function sectionTitle(section: SettingsSection) {
  const sections = SETTINGS_GROUPS.flatMap((group) => group.sections)
  return sections.find((candidate) => candidate.id === section)?.label ?? section
}

function typingInField(target: EventTarget) {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || target.closest('input, textarea, select') !== null
}

export function SettingsDialog({
  open,
  section,
  onSelectSection,
  onClose,
  workspacePath,
}: SettingsDialogProps) {
  const version = useVersion()
  const me = useMe()
  const search = useLocalStore(createSettingsSearch)
  const query = useStore(search)
  const searchRef = useRef<HTMLInputElement>(null)
  const navRef = useRef<HTMLDivElement>(null)
  const hidden = hiddenSettingsSections({
    auth: version.data?.auth,
    setup: version.data?.setup,
    signedIn: !!me.data,
    canManage: !!me.data && canManageMembers(me.data.role),
    hasDesktop: Boolean(desktop),
  })
  const shown = hidden.includes(section) ? 'general' : section

  function onOpenChange(next: boolean) {
    if (next) return
    onClose()
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== '/' || typingInField(event.target)) return
    event.preventDefault()
    searchRef.current?.focus()
  }

  let content
  switch (shown) {
    case 'general':
      content = <GeneralSection workspacePath={workspacePath} />
      break
    case 'agent':
      content = <AgentSection />
      break
    case 'sharing':
      content = <SharingSection />
      break
    case 'account':
      content = <AccountSection />
      break
    case 'members':
      content = <MembersSection />
      break
    case 'mcp-server':
      content = <McpServerSection />
      break
    case 'appearance':
      content = <AppearanceSection onClose={() => onOpenChange(false)} />
      break
    case 'formatting':
      content = <FormattingSection />
      break
    case 'engine':
      content = <EngineSection />
      break
    case 'about':
      content = <AboutSection />
      break
  }
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (!next) search.clear()
      }}
    >
      <DialogContent
        ref={search.attachOpen(open)}
        showCloseButton={false}
        initialFocus={() => navRef.current}
        onKeyDown={onKeyDown}
        className="flex h-[min(52rem,calc(100%-4rem))] w-[min(72rem,calc(100%-4rem))] max-w-none gap-0 overflow-hidden p-0 sm:max-w-none"
      >
        <div
          ref={navRef}
          tabIndex={-1}
          className="bg-sidebar border-border w-64 shrink-0 overflow-y-auto border-r outline-none"
        >
          <SettingsNav
            section={shown}
            onSelect={onSelectSection}
            hidden={hidden}
            query={query}
            onQueryChange={search.edit}
            searchRef={searchRef}
          />
        </div>
        <div className="bg-background text-foreground flex min-w-0 flex-1 flex-col">
          <PageHeader width="prose" className="shrink-0 pe-2">
            <DialogTitle render={<PageHeaderTitle />}>
              <span className="sr-only">Settings: </span>
              {sectionTitle(shown)}
            </DialogTitle>
            <PageHeaderActions>
              <DialogClose render={<Button variant="ghost" size="icon" aria-label="Close" tooltip="Close" />}>
                <XIcon />
              </DialogClose>
            </PageHeaderActions>
          </PageHeader>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <PageBody width="prose" className="gap-8 py-8">
              {content}
            </PageBody>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
