import type { QueryClient } from '@tanstack/react-query'
import { redact } from '@etlo/connector-sdk/redact'
import type { AgentComponent, AgentStep } from '@ui-sdk/react/agent'
import type { Pattern } from '@ui-sdk/core/testing'
import { SETTINGS_GROUPS, type SettingsSection } from '~/features/settings/settings-nav'
import { bootScreenStore } from '~/features/shell/boot-screen-store'
import type { FirstShowing } from '~/features/shell/first-showing-reducer'
import { firstShowingStore } from '~/features/shell/first-showing-store'
import { reportToShell, shellSnapshot } from '~/features/shell/shell'
import type { ShellState } from '~/features/shell/shell-reducer'
import type { WorkspaceView } from '~/hooks/workspace-view'
import { scheduleAnimationFrame, scheduleTimeout } from '~/lib/browser'

interface DevProofControl {
  role: string
  label: string
  selector: string
  disabled: boolean
  checked?: string
}

interface DevProofInspection {
  url: string
  view: WorkspaceView | undefined
  heading: string
  inDialog: boolean
  controls: DevProofControl[]
}

interface DevProofState {
  url: string
  view: WorkspaceView | undefined
  shell: ShellState
  bootDone: boolean
  firstShowing: FirstShowing
  fetching: number
  mutating: number
}

interface ProofAgentQuery {
  text?: string
  within?: string
  kind?: string
  closed?: boolean
  from?: number
}

interface ProofPatternCheck {
  ok: boolean
  error?: string
}

interface UiSdkProofBridge {
  snapshot: () => Promise<AgentComponent[]>
  act: (steps: AgentStep[]) => Promise<Record<string, unknown>>
  query: (options: ProofAgentQuery) => Promise<unknown>
  checkPattern: (selector: string, pattern: Pattern) => Promise<ProofPatternCheck>
}

interface SpecimenProofBridge extends UiSdkProofBridge {
  kind: 'specimen'
  settled: (timeoutMs?: number) => Promise<undefined>
  inspect: (scope?: string) => DevProofInspection
}

interface AppProofBridge extends UiSdkProofBridge {
  kind: 'app'
  go: (view: WorkspaceView) => void
  openSettings: (section?: SettingsSection) => void
  closeSettings: () => void
  openSearch: () => void
  closeSearch: () => void
  toggleAgent: () => void
  state: () => DevProofState
  settled: (timeoutMs?: number) => Promise<DevProofState>
  inspect: (scope?: string) => DevProofInspection
}

type EtloDevBridge = AppProofBridge | SpecimenProofBridge

declare global {
  interface Window {
    __etlo?: EtloDevBridge
  }
}

const SETTINGS_SECTIONS = new Set<SettingsSection>(
  SETTINGS_GROUPS.flatMap((group) => group.sections.map((section) => section.id)),
)

const SENSITIVE_PARAMS = ['invitation', 'token'] as const

export function sanitizeProofUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    for (const key of SENSITIVE_PARAMS) {
      if (parsed.searchParams.has(key)) parsed.searchParams.set(key, '[redacted]')
    }
    return parsed.toString()
  } catch {
    return rawUrl
  }
}

export function settingsSectionInUrl(search = window.location.search): SettingsSection | undefined {
  const value = new URLSearchParams(search).get('settings')
  if (!value) return undefined
  return SETTINGS_SECTIONS.has(value as SettingsSection) ? (value as SettingsSection) : undefined
}

function selectorForControl(element: Element, role: string): string {
  if (element.id) {
    if (role === 'checkbox') {
      const label = document.querySelector(`label[for="${CSS.escape(element.id)}"]`)
      if (label) return `label[for="${element.id}"]`
    }
    return `#${element.id}`
  }
  const ariaLabel = element.getAttribute('aria-label')
  if (ariaLabel) return `${element.tagName.toLowerCase()}[aria-label="${ariaLabel}"]`
  return element.tagName.toLowerCase()
}

function controlLabel(element: Element): string {
  const raw =
    element.getAttribute('aria-label') || element.textContent || element.getAttribute('placeholder') || ''
  return raw.trim().replaceAll(/\s+/g, ' ').slice(0, 60)
}

function controlChecked(element: Element): string | undefined {
  const ariaChecked = element.getAttribute('aria-checked')
  if (ariaChecked !== null) return ariaChecked
  if (element instanceof HTMLInputElement && element.type === 'checkbox') return String(element.checked)
  return undefined
}

function controlDisabled(element: Element): boolean {
  if (
    element instanceof HTMLButtonElement ||
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
  ) {
    return element.disabled
  }
  return element.getAttribute('aria-disabled') === 'true'
}

function describeControl(element: Element): DevProofControl | undefined {
  const rect = element.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) return undefined
  const role = element.getAttribute('role') ?? element.tagName.toLowerCase()
  const checked = controlChecked(element)
  return {
    role,
    label: controlLabel(element),
    selector: selectorForControl(element, role),
    disabled: controlDisabled(element),
    ...(checked !== undefined ? { checked } : {}),
  }
}

function inspectDevProofControls(
  readView: () => WorkspaceView | undefined,
  scope?: string,
): DevProofInspection {
  const dialog = document.querySelector('[role="dialog"]')
  const root = scope ? document.querySelector(scope) : (dialog ?? document.body)
  const url = sanitizeProofUrl(window.location.href)
  if (!root) {
    return { url, view: readView(), heading: '', inDialog: false, controls: [] }
  }
  const elements = root.querySelectorAll(
    'button, input, textarea, select, [role="checkbox"], [role="tab"], [role="combobox"], [role="menuitem"], a[href]',
  )
  const controls: DevProofControl[] = []
  for (const element of elements) {
    const described = describeControl(element)
    if (described) controls.push(described)
  }
  const heading = (root.querySelector('h1, h2, [role="heading"]')?.textContent ?? '').trim()
  return {
    url,
    view: readView(),
    heading,
    inDialog: Boolean(dialog),
    controls,
  }
}

function twoFrames(): Promise<void> {
  return new Promise((resolve) => {
    scheduleAnimationFrame(() => {
      scheduleAnimationFrame(resolve)
    })
  })
}

function isSettled(state: DevProofState): boolean {
  return state.bootDone && state.firstShowing !== 'loading' && state.fetching === 0 && state.mutating === 0
}

export interface DevProofBridgeOptions {
  queryClient: QueryClient
  navigate: (view: WorkspaceView) => void
  readView: () => WorkspaceView | undefined
}

let sharedAgentPromise: Promise<ReturnType<typeof import('@ui-sdk/react/agent').createAgent>> | undefined

function getUiSdkAgent() {
  sharedAgentPromise ??= import('@ui-sdk/react/agent').then(({ createAgent }) => createAgent())
  return sharedAgentPromise
}

const JWT_PATTERN = /\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g

function redactProofValue<T>(value: T): T {
  if (typeof value === 'string') return redact(value, {}).replaceAll(JWT_PATTERN, '***') as T
  if (Array.isArray(value)) return value.map((item) => redactProofValue(item)) as T
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactProofValue(item)])) as T
}

function createUiSdkProofBridge(): UiSdkProofBridge {
  return {
    snapshot: async () => {
      const agent = await getUiSdkAgent()
      return redactProofValue(agent.snapshot())
    },
    act: async (steps) => {
      const agent = await getUiSdkAgent()
      return redactProofValue({ ...(await agent.act({ steps })) })
    },
    query: async (options) => {
      const agent = await getUiSdkAgent()
      return redactProofValue(await agent.query(options))
    },
    checkPattern: async (selector, pattern) => {
      const root = document.querySelector(selector)
      if (!root) {
        return { ok: false, error: `No element matched selector ${JSON.stringify(selector)}` }
      }
      const { checkPattern } = await import('@ui-sdk/core/testing')
      try {
        await checkPattern(root, pattern)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

export function installSpecimenProofBridge(): () => void {
  const uiSdk = createUiSdkProofBridge()
  void getUiSdkAgent()
  window.__etlo = {
    kind: 'specimen',
    settled: async () => {
      await twoFrames()
      return undefined
    },
    inspect: (scope) => inspectDevProofControls(() => undefined, scope),
    ...uiSdk,
  }
  return () => {
    delete window.__etlo
  }
}

export function installDevProofBridge({
  queryClient,
  navigate,
  readView,
}: DevProofBridgeOptions): () => void {
  const uiSdk = createUiSdkProofBridge()
  void getUiSdkAgent()
  const readState = (): DevProofState => ({
    url: sanitizeProofUrl(window.location.href),
    view: readView(),
    shell: shellSnapshot(),
    bootDone: bootScreenStore.getSnapshot(),
    firstShowing: firstShowingStore.getSnapshot(),
    fetching: queryClient.isFetching(),
    mutating: queryClient.isMutating(),
  })

  const settled = async (timeoutMs = 8_000): Promise<DevProofState> => {
    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      if (isSettled(readState())) {
        await twoFrames()
        const confirmed = readState()
        if (isSettled(confirmed)) return confirmed
      }
      await new Promise<void>((resolve) => {
        scheduleTimeout(resolve, 25)
      })
    }
    const last = readState()
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for app to settle (bootDone=${last.bootDone}, firstShowing=${last.firstShowing}, fetching=${last.fetching}, mutating=${last.mutating}). Pass a larger timeout or inspect pending engine requests.`,
    )
  }

  window.__etlo = {
    kind: 'app',
    go: navigate,
    openSettings: (section = 'general') => reportToShell({ type: 'settings-opened', section }),
    closeSettings: () => reportToShell({ type: 'settings-closed' }),
    openSearch: () => reportToShell({ type: 'search-opened' }),
    closeSearch: () => reportToShell({ type: 'search-closed' }),
    toggleAgent: () => reportToShell({ type: 'column-toggled' }),
    state: readState,
    settled,
    inspect: (scope) => inspectDevProofControls(readView, scope),
    ...uiSdk,
  }

  return () => {
    delete window.__etlo
  }
}
