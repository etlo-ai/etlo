import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import eachMessageRecording from './fixtures/each-message.json'
import type { WalBudgetOutcome, WalBudgetPayload } from './wal-budget-worker.ts'

const WORKER = join(import.meta.dir, 'wal-budget-worker.ts')
const MAX_RSS_MB = 64
const MAX_EXEC_MS = 250
const CHILD_TIMEOUT_MS = 1200

type WalProbeResult =
  | (WalBudgetOutcome & { wallMs: number })
  | { status: 'timeout' | 'crashed'; wallMs: number; exitCode: number | null }

function runWalBudgetProbe(payload: WalBudgetPayload): WalProbeResult {
  const started = performance.now()
  const proc = Bun.spawnSync([process.execPath, 'run', WORKER, JSON.stringify(payload)], {
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const wallMs = Math.round(performance.now() - started)
  if (proc.exitedDueToTimeout) {
    return { status: 'timeout', wallMs, exitCode: proc.exitCode }
  }
  if (proc.exitCode !== 0) {
    return { status: 'crashed', wallMs, exitCode: proc.exitCode }
  }
  const parsed = JSON.parse(proc.stdout.toString().trim()) as WalBudgetOutcome
  return { ...parsed, wallMs }
}

describe('Postgres WAL subprocess resource-budget probes', () => {
  test('real pgoutput fixture frame parses well within RSS and CPU budgets', () => {
    const res = runWalBudgetProbe({ hex: eachMessageRecording.frames[0]! })
    expect(res.status).toBe('ok')
    if (res.status !== 'ok') return
    expect(res.totalMs).toBeLessThan(MAX_EXEC_MS)
    expect(res.rssDeltaMb).toBeLessThan(MAX_RSS_MB)
  })

  test.failing('Truncate with huge relationCount rejects cleanly without pre-allocating memory', () => {
    const buf = new Uint8Array(31)
    const view = new DataView(buf.buffer)
    buf[0] = 0x77
    buf[25] = 0x54
    view.setInt32(26, 50_000_000)
    buf[30] = 0
    const res = runWalBudgetProbe({ hex: Buffer.from(buf).toString('hex') })
    expect(res.status).toBe('error')
    if (res.status !== 'error') return
    expect(res.totalMs).toBeLessThan(MAX_EXEC_MS)
    expect(res.rssDeltaMb).toBeLessThan(MAX_RSS_MB)
  })
})
