import type { LayoutAuditResult } from './layout-audit'
import type { ProofSessionPage } from './session'

interface SpecimenPatternSpec {
  readonly pattern: string
  readonly selector: string
}

interface SpecimenOverlaySpec {
  readonly name: string
  readonly triggerRole?: 'button' | 'combobox'
  readonly triggerName: string
  readonly popupSelector: string
  readonly openPattern?: string
}

const SPECIMEN_PATTERNS: readonly SpecimenPatternSpec[] = [
  { pattern: 'tabs', selector: '[data-specimen="components"] [data-slot="tabs"]' },
  { pattern: 'radio-group', selector: '[data-slot="radio-group"]' },
  { pattern: 'slider', selector: '[data-slot="slider"]' },
  { pattern: 'switch', selector: '[data-slot="switch"]' },
  { pattern: 'checkbox', selector: '[data-slot="checkbox"]' },
  { pattern: 'disclosure', selector: '[data-slot="collapsible"]' },
  { pattern: 'combobox', selector: '[data-specimen="combobox"]' },
]

const SPECIMEN_OVERLAYS: readonly SpecimenOverlaySpec[] = [
  {
    name: 'dialog',
    triggerName: 'Open Dialog',
    popupSelector: '[data-slot="dialog-content"]',
    openPattern: 'dialog',
  },
  { name: 'popover', triggerName: 'Open Popover', popupSelector: '[data-slot="popover-content"]' },
  {
    name: 'dropdown-menu',
    triggerName: 'Menu',
    popupSelector: '[role="menu"]',
    openPattern: 'menu',
  },
  {
    name: 'select',
    triggerRole: 'combobox',
    triggerName: 'Cadence',
    popupSelector: '[data-slot="select-content"]',
  },
  {
    name: 'date-picker',
    triggerName: 'Start date',
    popupSelector: '[data-slot="popover-content"] [data-slot="calendar"]',
  },
  { name: 'color-field', triggerName: 'Pick Accent color', popupSelector: '[data-slot="popover-content"]' },
  {
    name: 'confirm-delete-dialog',
    triggerName: 'Confirm delete dialog',
    popupSelector: '[data-slot="dialog-content"]',
    openPattern: 'dialog',
  },
]

interface SpecimenPatternResult {
  pattern: string
  selector: string
  ok: boolean
  error?: string
}

interface SpecimenOverlayResult {
  name: string
  opened: boolean
  violations: number
  patternResult?: SpecimenPatternResult
  audit: LayoutAuditResult | null
}

export interface SpecimenAuditReport {
  patterns: SpecimenPatternResult[]
  overlays: SpecimenOverlayResult[]
  baseAudit: LayoutAuditResult
  snapshotBytes: number
  failedPatterns: SpecimenPatternResult[]
  failedOverlays: SpecimenOverlayResult[]
}

async function runPatternCheck(
  session: ProofSessionPage,
  pattern: string,
  selector: string,
): Promise<SpecimenPatternResult> {
  const result = await session.checkPattern(selector, pattern)
  return { pattern, selector, ok: result.ok, error: result.error }
}

async function auditOverlay(
  session: ProofSessionPage,
  spec: SpecimenOverlaySpec,
): Promise<SpecimenOverlayResult> {
  const trigger = session.page
    .getByRole(spec.triggerRole ?? 'button', { name: spec.triggerName, exact: true })
    .first()
  await trigger.scrollIntoViewIfNeeded()
  await trigger.click()
  const popup = session.page.locator(spec.popupSelector).filter({ visible: true }).first()
  const opened = await popup
    .waitFor({ state: 'visible', timeout: 2_000 })
    .then(() => true)
    .catch(() => false)
  const audit = opened ? await session.audit(spec.popupSelector) : null
  const patternResult =
    opened && spec.openPattern
      ? await runPatternCheck(session, spec.openPattern, spec.popupSelector)
      : undefined
  await session.page.keyboard.press('Escape')
  await session.page.waitForTimeout(120)
  return {
    name: spec.name,
    opened,
    violations: audit?.violations.length ?? 0,
    patternResult,
    audit,
  }
}

function overlayFailures(overlay: SpecimenOverlayResult): string[] {
  if (!overlay.opened) return [`overlay "${overlay.name}" failed to open`]
  const problems: string[] = []
  if (overlay.violations > 0) {
    problems.push(
      `overlay "${overlay.name}" had ${overlay.violations} layout violation(s): ${JSON.stringify(overlay.audit?.violations)}`,
    )
  }
  if (overlay.patternResult && !overlay.patternResult.ok) {
    problems.push(
      `overlay "${overlay.name}" pattern "${overlay.patternResult.pattern}": ${overlay.patternResult.error ?? 'failed'}`,
    )
  }
  return problems
}

export function collectSpecimenFailures(report: SpecimenAuditReport): string[] {
  const problems: string[] = []
  for (const failed of report.failedPatterns) {
    problems.push(`pattern "${failed.pattern}" (${failed.selector}): ${failed.error ?? 'failed'}`)
  }
  for (const overlay of report.failedOverlays) {
    problems.push(...overlayFailures(overlay))
  }
  if (report.baseAudit.violations.length > 0) {
    problems.push(
      `base page had ${report.baseAudit.violations.length} layout violation(s): ${JSON.stringify(report.baseAudit.violations)}`,
    )
  }
  return problems
}

export async function runSpecimenAudit(session: ProofSessionPage): Promise<SpecimenAuditReport> {
  const baseAudit = await session.audit()
  const snapshotRaw: unknown = await session.snapshot()
  const snapshotBytes =
    typeof snapshotRaw === 'string' ? snapshotRaw.length : JSON.stringify(snapshotRaw).length

  const patterns: SpecimenPatternResult[] = []
  for (const spec of SPECIMEN_PATTERNS) {
    patterns.push(await runPatternCheck(session, spec.pattern, spec.selector))
  }

  const overlays: SpecimenOverlayResult[] = []
  for (const spec of SPECIMEN_OVERLAYS) {
    overlays.push(await auditOverlay(session, spec))
  }

  const failedPatterns = patterns.filter((result) => !result.ok)
  const failedOverlays = overlays.filter(
    (entry) =>
      !entry.opened || entry.violations > 0 || (entry.patternResult !== undefined && !entry.patternResult.ok),
  )

  return {
    patterns,
    overlays,
    baseAudit,
    snapshotBytes,
    failedPatterns,
    failedOverlays,
  }
}
