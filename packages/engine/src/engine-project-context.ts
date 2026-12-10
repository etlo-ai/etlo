import { parseNamedRegion, parseWeekStart } from '@etlo/calendar'
import type { Principal } from './auth/principal.ts'
import type { ProjectChanges, RebuildAfterCommit } from './workspace/project-change.ts'
import {
  assertProjectContextSize,
  PROJECT_CONTEXT_FILE,
  type ProjectContext,
} from './workspace/project-context.ts'
import {
  PROJECT_FILE,
  parseCurrencyCode,
  parseProjectName,
  type ProjectSettingsPatch,
  type ProjectTimezone,
} from './workspace/project-file.ts'
import type { Workspace } from './workspace/workspace.ts'

export interface ProjectSettingsInput {
  timezone?: string
  name?: string | null
  currency?: string
  weekStart?: string
}

function validateProjectSettingsPatch(input: ProjectSettingsInput): ProjectSettingsPatch {
  const patch: ProjectSettingsPatch = {}
  if (input.timezone !== undefined) {
    const timezone = parseNamedRegion(input.timezone)
    if (timezone === null) {
      throw new Error(
        `${JSON.stringify(input.timezone)} is not a named region; pick a place such as "Europe/Berlin", or "UTC"`,
      )
    }
    patch.timezone = timezone
  }
  if (input.name !== undefined) {
    const parsed = parseProjectName(input.name)
    if (!parsed.ok) throw new Error(`Workspace name ${parsed.problem}`)
    patch.name = parsed.name
  }
  if (input.currency !== undefined) {
    const currency = parseCurrencyCode(input.currency)
    if (currency === null) {
      throw new Error(
        `${JSON.stringify(input.currency)} is not a 3-letter ISO currency code such as "USD" or "EUR"`,
      )
    }
    patch.currency = currency
  }
  if (input.weekStart !== undefined) {
    const weekStart = parseWeekStart(input.weekStart)
    if (weekStart === null) {
      throw new Error(
        `${JSON.stringify(input.weekStart)} is not a valid week start; pick "monday" or "sunday"`,
      )
    }
    patch.weekStart = weekStart
  }
  return patch
}

function projectSettingsCommitMessage(patch: ProjectSettingsPatch): string {
  const parts: string[] = []
  if (patch.name !== undefined) {
    parts.push(patch.name === null ? 'Cleared the workspace name' : `Named the workspace "${patch.name}"`)
  }
  if (patch.timezone !== undefined) parts.push(`Set the project timezone to ${patch.timezone}`)
  if (patch.currency !== undefined) parts.push(`Set the default currency to ${patch.currency}`)
  if (patch.weekStart !== undefined) parts.push(`Set the week start to ${patch.weekStart}`)
  return parts.length > 0 ? parts.join('; ') : 'Updated project settings'
}

export async function saveProjectSettingsChange(
  workspace: Workspace,
  reloadClock: () => Promise<unknown>,
  rebuildAfterCommit: RebuildAfterCommit,
  changes: ProjectChanges,
  by: Principal['subject'],
  input: ProjectSettingsInput,
) {
  const patch = validateProjectSettingsPatch(input)
  const message = projectSettingsCommitMessage(patch)
  const changed = await changes.make({
    paths: [PROJECT_FILE],
    message,
    by,
    run: () => workspace.saveProjectSettings(patch),
  })
  await reloadClock()
  if (patch.timezone !== undefined || patch.weekStart !== undefined) {
    await rebuildAfterCommit(message)
  }
  return changed
}

export async function saveProjectTimezoneChange(
  workspace: Workspace,
  rebuildAfterCommit: RebuildAfterCommit,
  changes: ProjectChanges,
  by: Principal['subject'],
  name: string,
) {
  const timezone = parseNamedRegion(name)
  if (timezone === null) {
    throw new Error(
      `${JSON.stringify(name)} is not a named region; pick a place such as "Europe/Berlin", or "UTC"`,
    )
  }
  const message = `Set the project timezone to ${timezone}`
  const changed = await changes.make({
    paths: [PROJECT_FILE],
    message,
    by,
    run: () => workspace.saveProjectTimezone(timezone),
  })
  await rebuildAfterCommit(message)
  const saved: ProjectTimezone = { kind: 'named', timezone }
  return { ...changed, result: saved }
}

export async function maskProjectContext(
  context: ProjectContext,
  mask: (text: string) => Promise<string>,
): Promise<ProjectContext> {
  if (context.kind === 'missing') return context
  try {
    if (context.kind === 'present') {
      const markdown = await mask(context.markdown)
      return { kind: 'present', markdown, bytes: Buffer.byteLength(markdown, 'utf8') }
    }
    return { ...context, problem: await mask(context.problem) }
  } catch {
    return {
      kind: 'problem',
      markdown: '',
      bytes: context.bytes,
      problem: 'Project context could not be shown because saved secrets could not be read for redaction.',
    }
  }
}

export async function saveMaskedProjectContext(
  workspace: Workspace,
  mask: (text: string) => Promise<string>,
  changes: ProjectChanges,
  by: Principal['subject'],
  markdown: string,
) {
  assertProjectContextSize(markdown)
  const message = markdown.trim() === '' ? 'Cleared project context' : 'Updated project context'
  const changed = await changes.make({
    paths: [PROJECT_CONTEXT_FILE],
    message,
    by,
    run: () => workspace.saveProjectContext(markdown),
  })
  return { ...changed, result: await maskProjectContext(changed.result, mask) }
}
