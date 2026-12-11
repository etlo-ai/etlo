import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseViewportFlag, wrapInlineProofSource } from './proof'
import { findChromeBinary, waitForStreamMarker } from './proof/chrome'
import {
  createSeededRng,
  formatReproScript,
  planWalkStep,
  shrinkFailureSequence,
  type WalkSnapshotComponent,
} from './proof/walk'
import { daemonArgsForFlags, sameFlags } from './proof/daemon'
import { cloneWorkspace, createEngineApi, sanitizeProofUrl, startMockApi } from './proof/helpers'
import { summarizeDuplicateFetches } from './proof/oracles'
import { discoverProofFiles, runWithConcurrency } from './proof/runner'
import { collectSpecimenFailures, type SpecimenAuditReport } from './proof/specimen-audit'
import { proofChecksFor } from './proof-gate'

test('findChromeBinary errors with instructions when ETLO_PROOF_CHROME points to a missing file', () => {
  expect(() => findChromeBinary({ ETLO_PROOF_CHROME: '/nonexistent/chrome-binary' })).toThrow(
    'ETLO_PROOF_CHROME points to a missing binary',
  )
})

test('waitForStreamMarker extracts the rest of the line after the marker', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'booting...\nDevTools listening on ws://127.0.0.1:9999/devtools/browser/abc\n',
        ),
      )
      controller.close()
    },
  })
  const found = await waitForStreamMarker(stream, 'DevTools listening on ', 1_000, 'test')
  expect(found).toBe('ws://127.0.0.1:9999/devtools/browser/abc')
})

test('waitForStreamMarker rejects clearly when the stream ends before the marker', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('fatal error\n'))
      controller.close()
    },
  })
  await expect(waitForStreamMarker(stream, 'READY ', 1_000, 'Chrome')).rejects.toThrow(
    'Chrome exited before printing "READY "',
  )
})

test('sameFlags compares all proof daemon flags', () => {
  const base = { mockAgent: false, fakeSignIns: false, auth: false, privateNetwork: false }
  expect(sameFlags(base, { ...base })).toBe(true)
  expect(sameFlags(base, { ...base, privateNetwork: true })).toBe(false)
  expect(sameFlags(base, { ...base, mockAgent: true })).toBe(false)
})

test('cloneWorkspace duplicates files into a clean destination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-proof-clone-'))
  try {
    const src = join(dir, 'src')
    const dest = join(dir, 'dest')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'note.txt'), 'hello proof')
    await cloneWorkspace(src, dest)
    expect(await readFile(join(dest, 'note.txt'), 'utf8')).toBe('hello proof')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('startMockApi and createEngineApi round-trip authenticated JSON requests', async () => {
  const mock = startMockApi(async (request) => {
    const url = new URL(request.url)
    if (url.pathname === '/api/query') {
      const body = (await request.json()) as { sql: string }
      return Response.json({
        columns: [{ name: 'sql' }],
        rows: [{ sql: body.sql, auth: request.headers.get('authorization') }],
      })
    }
    return Response.json({ ok: true })
  })
  try {
    const api = createEngineApi(mock.url, 'test-token')
    expect(await api.get('/api/version')).toEqual({ ok: true })
    const queried = await api.query('select 1')
    expect(queried.rows).toEqual([{ sql: 'select 1', auth: 'Bearer test-token' }])
  } finally {
    mock.close()
  }
})

test('sanitizeProofUrl redacts invitation and token query parameters and invitation path segments', () => {
  expect(sanitizeProofUrl('http://localhost:5173/?invitation=secret-123&view=data')).toBe(
    'http://localhost:5173/?invitation=%5Bredacted%5D&view=data',
  )
  expect(sanitizeProofUrl('http://localhost:5173/?token=abc')).toBe(
    'http://localhost:5173/?token=%5Bredacted%5D',
  )
  expect(sanitizeProofUrl('http://localhost:5173/api/invitations/inv-secret-9/accept')).toBe(
    'http://localhost:5173/api/invitations/[redacted]/accept',
  )
  expect(sanitizeProofUrl('/?invitation=secret-123')).toBe('/?invitation=%5Bredacted%5D')
})

test('wrapInlineProofSource wraps a bare script body with proof context bindings', () => {
  const wrapped = wrapInlineProofSource("await goto('/?view=data')\nawait snap('Data')")
  expect(wrapped).toContain('export default async function ({')
  expect(wrapped).toContain(
    'snapshot, act, query, checkPattern, auditPatterns, uiSdkReport, telemetry, resetTelemetry, freezeClock, audit, snap',
  )
  expect(wrapped).toContain("await goto('/?view=data')")
})

test('wrapInlineProofSource passes through modules that already export a default function', () => {
  const full = "export default async function ({ goto }) { await goto('/') }"
  expect(wrapInlineProofSource(full)).toBe(full)
})

test('wrapInlineProofSource still wraps bare bodies that mention export default in a comment', () => {
  const bare = "// no export default needed\nawait goto('/?view=data')"
  const wrapped = wrapInlineProofSource(bare)
  expect(wrapped).toStartWith('export default async function ({')
  expect(wrapped).toContain("await goto('/?view=data')")
})

test('collectSpecimenFailures reports pattern, overlay, and base layout failures cleanly', () => {
  const base: SpecimenAuditReport = {
    patterns: [{ pattern: 'tabs', selector: '[data-slot="tabs"]', ok: true }],
    overlays: [
      {
        name: 'dialog',
        opened: true,
        violations: 0,
        audit: { elapsedMs: 1, controlsChecked: 2, violations: [] },
      },
    ],
    baseAudit: { elapsedMs: 1, controlsChecked: 10, violations: [] },
    snapshotBytes: 512,
    failedPatterns: [],
    failedOverlays: [],
  }
  expect(collectSpecimenFailures(base)).toEqual([])

  const broken: SpecimenAuditReport = {
    ...base,
    failedPatterns: [{ pattern: 'menu', selector: '[role="menu"]', ok: false, error: 'ArrowDown stuck' }],
    failedOverlays: [
      { name: 'popover', opened: false, violations: 0, audit: null },
      {
        name: 'dialog',
        opened: true,
        violations: 1,
        patternResult: { pattern: 'dialog', selector: '[role="dialog"]', ok: false, error: 'Escape failed' },
        audit: {
          elapsedMs: 1,
          controlsChecked: 2,
          violations: [{ kind: 'horizontal-overflow', detail: 'overflowed by 8px' }],
        },
      },
    ],
    baseAudit: {
      elapsedMs: 1,
      controlsChecked: 10,
      violations: [{ kind: 'sibling-overlap', target: 'button', detail: 'overlapped' }],
    },
  }
  const failures = collectSpecimenFailures(broken)
  expect(failures).toHaveLength(5)
  expect(failures[0]).toContain('pattern "menu"')
  expect(failures[1]).toContain('overlay "popover" failed to open')
  expect(failures[2]).toContain('overlay "dialog" had 1 layout violation')
  expect(failures[3]).toContain('overlay "dialog" pattern "dialog"')
  expect(failures[4]).toContain('base page had 1 layout violation')
})

test('planWalkStep skips destructive, confirm, and offPage components and passes button names to container menus', () => {
  const rng = createSeededRng(42)
  const components: WalkSnapshotComponent[] = [
    { ref: 'c1', component: 'button', label: 'Delete workspace', actions: ['press'] },
    { ref: 'c2', component: 'button', label: 'Offscreen', offPage: true, actions: ['press'] },
    { ref: 'c3', component: 'button', label: 'Needs confirm', confirm: 'Are you sure?', actions: ['press'] },
    {
      ref: 'c4',
      component: 'menu',
      label: 'Row menu',
      buttons: ['Delete row', 'Copy link'],
      actions: ['press'],
    },
  ]
  const move = planWalkStep(components, rng)
  expect(move).toEqual({
    kind: 'act',
    ref: 'c4',
    component: 'menu',
    label: 'Row menu',
    action: 'press',
    args: ['Copy link'],
  })
  expect(planWalkStep(components.slice(0, 3), rng)).toEqual({ kind: 'escape' })
})

test('shrinkFailureSequence reduces a long trace to the minimal reproducing steps', async () => {
  const steps = ['goto:/a', 'noise1', 'noise2', 'trigger1', 'noise3', 'trigger2', 'noise4']
  const shrunk = await shrinkFailureSequence(steps, async (candidate) => {
    const i0 = candidate.indexOf('goto:/a')
    const i1 = candidate.indexOf('trigger1')
    const i2 = candidate.indexOf('trigger2')
    return i0 !== -1 && i1 > i0 && i2 > i1
  })
  expect(shrunk).toEqual(['goto:/a', 'trigger1', 'trigger2'])
})

test('formatReproScript emits a runnable inline proof command', () => {
  const script = formatReproScript([
    { kind: 'goto', path: '/?view=connectors' },
    { kind: 'act', ref: 'c9', component: 'button', label: 'Build a connector', action: 'press', args: [] },
    { kind: 'escape' },
  ])
  expect(script).toContain("bun run proof - <<'EOF'")
  expect(script).toContain('await goto("/?view=connectors")')
  expect(script).toContain('ref: "Build a connector"')
  expect(script).toContain("await page.keyboard.press('Escape')")
})

test('summarizeDuplicateFetches counts only repeated API keys sorted descending', () => {
  expect(
    summarizeDuplicateFetches([
      'GET /api/overview',
      'GET /api/metrics',
      'GET /api/overview',
      'GET /api/metrics',
      'GET /api/metrics',
      'POST /api/query',
    ]),
  ).toEqual([
    { key: 'GET /api/metrics', count: 3 },
    { key: 'GET /api/overview', count: 2 },
  ])
})

test('discoverProofFiles finds checked-in *.proof.ts suites and runWithConcurrency preserves order', async () => {
  const files = await discoverProofFiles(process.cwd(), ['scripts/proof/suites'])
  expect(files.some((file) => file.endsWith('core-views.proof.ts'))).toBe(true)
  expect(files.some((file) => file.endsWith('fault-resilience.proof.ts'))).toBe(true)

  let active = 0
  let peak = 0
  const output = await runWithConcurrency([1, 2, 3, 4, 5], 2, async (value) => {
    active++
    peak = Math.max(peak, active)
    await Promise.resolve()
    await Promise.resolve()
    active--
    return value * 10
  })
  expect(output).toEqual([10, 20, 30, 40, 50])
  expect(peak).toBeLessThanOrEqual(2)
})

test('daemonArgsForFlags forwards active proof flags and idle timeout', () => {
  expect(
    daemonArgsForFlags({ mockAgent: false, fakeSignIns: false, auth: false, privateNetwork: false }, 10),
  ).toEqual(['up', '--idle-minutes', '10'])
  expect(
    daemonArgsForFlags({ mockAgent: true, fakeSignIns: true, auth: false, privateNetwork: true }, 15),
  ).toEqual(['up', '--idle-minutes', '15', '--mock-agent', '--fake-sign-ins', '--private-network'])
})

test('proofChecksFor selects built suite and specimen checks from changed paths', () => {
  expect(proofChecksFor(['packages/engine/src/engine.ts', 'README.md'])).toEqual([])
  expect(proofChecksFor(['apps/desktop/src/features/data/data-view.tsx'])).toEqual(['run-built'])
  expect(proofChecksFor(['apps/desktop/src/components/ui/button.tsx'])).toEqual(['run-built', 'specimen'])
  expect(proofChecksFor(['packages/theme/src/tokens.ts'])).toEqual(['run-built', 'specimen'])
})

test('parseViewportFlag parses WxH viewports and rejects malformed or tiny dimensions', () => {
  expect(parseViewportFlag(undefined)).toEqual({})
  expect(parseViewportFlag('900x700')).toEqual({ width: 900, height: 700 })
  expect(parseViewportFlag(' 1600X1000 ')).toEqual({ width: 1600, height: 1000 })
  expect(() => parseViewportFlag('900')).toThrow('expected WxH')
  expect(() => parseViewportFlag('200x200')).toThrow('width must be >= 320')
})
