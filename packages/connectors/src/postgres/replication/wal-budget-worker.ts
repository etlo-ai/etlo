import { parseReplicationFrame } from './parse.ts'

export interface WalBudgetPayload {
  hex: string
}

export interface WalBudgetOutcome {
  status: 'ok' | 'error'
  totalMs: number
  rssDeltaMb: number
  error?: string
}

function runWalProbe(payload: WalBudgetPayload): WalBudgetOutcome {
  const bytes = Uint8Array.from(Buffer.from(payload.hex, 'hex'))
  const started = performance.now()
  const memBefore = process.memoryUsage().rss
  try {
    parseReplicationFrame(bytes)
    return {
      status: 'ok',
      totalMs: performance.now() - started,
      rssDeltaMb: Math.round(((process.memoryUsage().rss - memBefore) / (1024 * 1024)) * 10) / 10,
    }
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    return {
      status: 'error',
      totalMs: performance.now() - started,
      rssDeltaMb: Math.round(((process.memoryUsage().rss - memBefore) / (1024 * 1024)) * 10) / 10,
      error: msg.slice(0, 300),
    }
  }
}

if (import.meta.main) {
  const raw = process.argv[2]
  if (!raw) process.exit(2)
  const payload = JSON.parse(raw) as WalBudgetPayload
  const outcome = runWalProbe(payload)
  process.stdout.write(`${JSON.stringify(outcome)}\n`)
}
