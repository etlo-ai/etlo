import type { Browser } from 'playwright-core'
import type { LayoutViolation } from './layout-audit'
import type { ProofCspViolation, ProofUiSdkRelay, ProofUiSdkWarning } from './oracles'
import { openProofSessionPage, type ProofColorScheme, type ProofSessionPage } from './session'

export interface WalkSnapshotComponent {
  ref: string
  component: string
  label?: string
  open?: boolean
  offPage?: boolean
  confirm?: string
  buttons?: string[]
  items?: { value: string; label: string }[]
  actions?: string[]
}

export type WalkMove =
  | { kind: 'goto'; path: string }
  | { kind: 'escape' }
  | {
      kind: 'act'
      ref: string
      component: string
      label?: string
      action: string
      args: unknown[]
    }

type WalkFinding =
  | { step: number; kind: 'layout-violation'; move: WalkMove; violations: LayoutViolation[] }
  | { step: number; kind: 'page-error'; move: WalkMove; errors: string[] }
  | { step: number; kind: 'http-error'; move: WalkMove; errors: { status: number; url: string }[] }
  | { step: number; kind: 'csp-violation'; move: WalkMove; violations: ProofCspViolation[] }
  | { step: number; kind: 'dialog-pattern'; move: WalkMove; error: string }
  | { step: number; kind: 'ui-sdk-warn'; move: WalkMove; warnings: ProofUiSdkWarning[] }
  | { step: number; kind: 'ui-sdk-relay'; move: WalkMove; relays: ProofUiSdkRelay[] }
  | { step: number; kind: 'act-error'; move: WalkMove; error: string }

interface WalkRepro {
  findingKind: WalkFinding['kind']
  originalSteps: number
  minimalSteps: WalkMove[]
  script: string
}

export interface WalkReport {
  seed: number
  stepsRequested: number
  stepsExecuted: number
  elapsedMs: number
  msPerStep: number
  findingsByKind: Record<string, number>
  hardFailures: number
  warnings: number
  findings: WalkFinding[]
  repro?: WalkRepro
}

export interface WalkOptions {
  browser: Browser
  webUrl: string
  outDir: string
  width?: number
  height?: number
  colorScheme: ProofColorScheme
  authMode: boolean
  seed: number
  steps: number
  routes: readonly string[]
  shrink: boolean
}

export const DEFAULT_WALK_ROUTES: readonly string[] = [
  '/?dashboard=sales',
  '/?metric=won_revenue',
  '/?view=data',
  '/?view=connectors',
  '/?view=community',
  '/?view=history',
  '/?view=chat',
]

const DESTRUCTIVE_LABEL_PATTERN = /\b(delete|remove|reset|clear cache|drop|destroy|sign out|quit|revoke)\b/i
const CONTAINER_PRESS_COMPONENTS = new Set(['menu', 'dialog', 'alertdialog', 'popover'])

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 0x1_0000_0000
  }
}

function pick<Item>(items: readonly Item[], next: () => number): Item {
  return items[Math.floor(next() * items.length)] as Item
}

function isSafeComponent(component: WalkSnapshotComponent): boolean {
  if (component.offPage || component.confirm) return false
  if (!Array.isArray(component.actions) || component.actions.length === 0) return false
  if (component.label && DESTRUCTIVE_LABEL_PATTERN.test(component.label)) return false
  return true
}

function choosePressAction(
  component: WalkSnapshotComponent,
  next: () => number,
): { action: string; args: unknown[] } | undefined {
  if (!CONTAINER_PRESS_COMPONENTS.has(component.component)) return { action: 'press', args: [] }
  const safeButtons = (component.buttons ?? []).filter((name) => !DESTRUCTIVE_LABEL_PATTERN.test(name))
  return safeButtons.length > 0 ? { action: 'press', args: [pick(safeButtons, next)] } : undefined
}

function chooseValueAction(
  component: WalkSnapshotComponent,
  next: () => number,
): { action: string; args: unknown[] } | undefined {
  if (!component.items || component.items.length === 0) return undefined
  return { action: 'setValue', args: [pick(component.items, next).value] }
}

function chooseActionForComponent(
  component: WalkSnapshotComponent,
  next: () => number,
): { action: string; args: unknown[] } | undefined {
  const actions = component.actions ?? []
  if (actions.includes('setOpen') && next() < 0.5) return { action: 'setOpen', args: [!component.open] }
  if (actions.includes('setValue')) {
    const picked = chooseValueAction(component, next)
    if (picked) return picked
  }
  if (actions.includes('toggle')) return { action: 'toggle', args: [] }
  if (actions.includes('press')) {
    const press = choosePressAction(component, next)
    if (press) return press
  }
  return actions.includes('setOpen') ? { action: 'setOpen', args: [!component.open] } : undefined
}

export function planWalkStep(components: readonly WalkSnapshotComponent[], next: () => number): WalkMove {
  const candidates: WalkMove[] = []
  for (const component of components) {
    if (!isSafeComponent(component)) continue
    const chosen = chooseActionForComponent(component, next)
    if (!chosen) continue
    candidates.push({
      kind: 'act',
      ref: component.ref,
      component: component.component,
      ...(component.label ? { label: component.label } : {}),
      action: chosen.action,
      args: chosen.args,
    })
  }
  return candidates.length === 0 ? { kind: 'escape' } : pick(candidates, next)
}

export async function shrinkFailureSequence<Step>(
  steps: readonly Step[],
  reproduces: (candidate: readonly Step[]) => Promise<boolean>,
  maxAttempts = 40,
): Promise<Step[]> {
  let current = [...steps]
  let attempts = 0
  let chunkSize = Math.max(1, Math.floor(current.length / 2))
  while (chunkSize >= 1 && current.length > 1 && attempts < maxAttempts) {
    let shrank = false
    for (let start = 0; start < current.length && attempts < maxAttempts; start += chunkSize) {
      const candidate = [...current.slice(0, start), ...current.slice(start + chunkSize)]
      if (candidate.length === 0) continue
      attempts++
      if (await reproduces(candidate)) {
        current = candidate
        shrank = true
        break
      }
    }
    chunkSize = shrank
      ? Math.min(chunkSize, Math.max(1, Math.floor(current.length / 2)))
      : Math.floor(chunkSize / 2)
  }
  return current
}

export function formatReproScript(steps: readonly WalkMove[]): string {
  const lines = ["bun run proof - <<'EOF'"]
  for (const step of steps) {
    if (step.kind === 'goto') {
      lines.push(`await goto(${JSON.stringify(step.path)})`)
    } else if (step.kind === 'escape') {
      lines.push("await page.keyboard.press('Escape')")
    } else {
      const target = step.label ?? step.ref
      lines.push(
        `await act([{ ref: ${JSON.stringify(target)}, action: ${JSON.stringify(step.action)}, args: ${JSON.stringify(step.args)} }])`,
      )
    }
  }
  lines.push('const layout = await audit()')
  lines.push('assertNoErrors()')
  lines.push('return { layout }')
  lines.push('EOF')
  return lines.join('\n')
}

async function executeWalkMove(session: ProofSessionPage, move: WalkMove): Promise<string | undefined> {
  if (move.kind === 'goto') {
    await session.goto(move.path)
    return undefined
  }
  if (move.kind === 'escape') {
    await session.page.keyboard.press('Escape')
    await session.page.waitForTimeout(80)
    return undefined
  }
  try {
    await session.act([{ ref: move.ref, action: move.action, args: move.args }])
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
  }
}

async function checkHardFailure(session: ProofSessionPage): Promise<WalkFinding['kind'] | undefined> {
  if (session.errors.page.length > 0) return 'page-error'
  if (session.errors.csp.length > 0) return 'csp-violation'
  if (session.errors.http.length > 0) return 'http-error'
  const layout = await session.audit()
  return layout.violations.length > 0 ? 'layout-violation' : undefined
}

async function replayForKind(
  options: WalkOptions,
  steps: readonly WalkMove[],
  expectedKind: WalkFinding['kind'],
): Promise<boolean> {
  if (!steps.some((step) => step.kind === 'goto')) return false
  const session = await openProofSessionPage(options.browser, {
    baseUrl: options.webUrl,
    outDir: options.outDir,
    width: options.width,
    height: options.height,
    colorScheme: options.colorScheme,
    authMode: options.authMode,
  })
  try {
    for (const move of steps) {
      if (await executeWalkMove(session, move)) return false
      if ((await checkHardFailure(session)) === expectedKind) return true
    }
    return false
  } finally {
    await session.close()
  }
}

function isHardFinding(finding: WalkFinding): boolean {
  return (
    finding.kind === 'layout-violation' ||
    finding.kind === 'page-error' ||
    finding.kind === 'http-error' ||
    finding.kind === 'csp-violation'
  )
}

function drainSessionErrors(session: ProofSessionPage, step: number, move: WalkMove): WalkFinding[] {
  const found: WalkFinding[] = []
  if (session.errors.page.length > 0) {
    found.push({ step, kind: 'page-error', move, errors: [...session.errors.page] })
    session.errors.page.length = 0
  }
  if (session.errors.csp.length > 0) {
    found.push({ step, kind: 'csp-violation', move, violations: [...session.errors.csp] })
    session.errors.csp.length = 0
  }
  if (session.errors.http.length > 0) {
    found.push({ step, kind: 'http-error', move, errors: [...session.errors.http] })
    session.errors.http.length = 0
  }
  return found
}

async function inspectStepOracles(
  session: ProofSessionPage,
  step: number,
  move: WalkMove,
  seenWarnings: Set<string>,
  seenRelays: Set<string>,
): Promise<WalkFinding[]> {
  const found = drainSessionErrors(session, step, move)
  const layout = await session.audit()
  if (layout.violations.length > 0) {
    found.push({ step, kind: 'layout-violation', move, violations: layout.violations })
  }
  const uiSdk = await session.uiSdkReport()
  const freshWarns = uiSdk.warnings.filter((warn) => {
    const key = `${warn.component}#${warn.id}:${warn.message}`
    if (seenWarnings.has(key)) return false
    seenWarnings.add(key)
    return true
  })
  if (freshWarns.length > 0) found.push({ step, kind: 'ui-sdk-warn', move, warnings: freshWarns })
  const freshRelays = uiSdk.relays.filter((relay) => {
    const key = `${relay.component}#${relay.id}:${relay.keys.join(',')}`
    if (seenRelays.has(key)) return false
    seenRelays.add(key)
    return true
  })
  if (freshRelays.length > 0) found.push({ step, kind: 'ui-sdk-relay', move, relays: freshRelays })
  if ((await session.page.locator('[role="dialog"]:visible').count()) > 0) {
    const pattern = await session.checkPattern('[role="dialog"]', 'dialog')
    if (!pattern.ok && pattern.error) {
      found.push({ step, kind: 'dialog-pattern', move, error: pattern.error })
    }
    await session.page.keyboard.press('Escape')
    await session.page.waitForTimeout(80)
  }
  return found
}

function summarizeWalkFindings(findings: readonly WalkFinding[]) {
  const findingsByKind: Record<string, number> = {}
  let hardFailures = 0
  let warnings = 0
  for (const finding of findings) {
    findingsByKind[finding.kind] = (findingsByKind[finding.kind] ?? 0) + 1
    if (isHardFinding(finding)) hardFailures++
    else warnings++
  }
  return { findingsByKind, hardFailures, warnings }
}

async function runWalkLoop(
  session: ProofSessionPage,
  routes: readonly string[],
  steps: number,
  rng: () => number,
) {
  const trace: WalkMove[] = []
  const findings: WalkFinding[] = []
  const seenWarnings = new Set<string>()
  const seenRelays = new Set<string>()
  let firstHardTrace: { kind: WalkFinding['kind']; trace: WalkMove[] } | undefined

  const startMove: WalkMove = { kind: 'goto', path: routes[0] ?? '/' }
  trace.push(startMove)
  await session.goto(startMove.path)
  findings.push(...(await inspectStepOracles(session, 0, startMove, seenWarnings, seenRelays)))

  for (let step = 1; step <= steps; step++) {
    const move: WalkMove =
      step % 12 === 0 && routes.length > 1
        ? { kind: 'goto', path: pick(routes, rng) }
        : planWalkStep((await session.snapshot()) as WalkSnapshotComponent[], rng)
    trace.push(move)
    const actError = await executeWalkMove(session, move)
    if (actError) findings.push({ step, kind: 'act-error', move, error: actError })
    const stepFindings = await inspectStepOracles(session, step, move, seenWarnings, seenRelays)
    findings.push(...stepFindings)
    if (!firstHardTrace) {
      const hard = stepFindings.find(isHardFinding)
      if (hard) firstHardTrace = { kind: hard.kind, trace: [...trace] }
    }
  }
  return { trace, findings, firstHardTrace }
}

export async function runSemanticWalk(options: WalkOptions): Promise<WalkReport> {
  const routes = options.routes.length > 0 ? options.routes : DEFAULT_WALK_ROUTES
  const startedAt = performance.now()
  const session = await openProofSessionPage(options.browser, {
    baseUrl: options.webUrl,
    outDir: options.outDir,
    width: options.width,
    height: options.height,
    colorScheme: options.colorScheme,
    authMode: options.authMode,
  })
  let loopResult: Awaited<ReturnType<typeof runWalkLoop>>
  try {
    loopResult = await runWalkLoop(session, routes, options.steps, createSeededRng(options.seed))
  } finally {
    await session.close()
  }

  let repro: WalkRepro | undefined
  if (options.shrink && loopResult.firstHardTrace) {
    const target = loopResult.firstHardTrace
    const minimalSteps = await shrinkFailureSequence(target.trace, (candidate) =>
      replayForKind(options, candidate, target.kind),
    )
    repro = {
      findingKind: target.kind,
      originalSteps: target.trace.length,
      minimalSteps,
      script: formatReproScript(minimalSteps),
    }
  }

  const elapsedMs = Math.round(performance.now() - startedAt)
  return {
    seed: options.seed,
    stepsRequested: options.steps,
    stepsExecuted: loopResult.trace.length,
    elapsedMs,
    msPerStep: Math.round(elapsedMs / Math.max(1, loopResult.trace.length)),
    ...summarizeWalkFindings(loopResult.findings),
    findings: loopResult.findings,
    ...(repro ? { repro } : {}),
  }
}
