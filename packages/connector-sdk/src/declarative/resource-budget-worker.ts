import { EXPRESSION_LIMITS, RECORDS_LIMITS, Template } from './expressions.ts'

export interface ExpressionBudgetPayload {
  expr: string
  mode: 'value' | 'compute' | 'render' | 'records' | 'parseOnly'
  useRecordsLimits?: boolean
  input?: Record<string, unknown>
}

export interface ExpressionBudgetOutcome {
  status: 'ok' | 'parse_error' | 'error'
  totalMs: number
  rssDeltaMb: number
  error?: string
}

function measureRssDeltaMb(memBefore: number): number {
  return Math.round(((process.memoryUsage().rss - memBefore) / (1024 * 1024)) * 10) / 10
}

function buildInput(raw: Record<string, unknown> | undefined) {
  const data = raw ?? {}
  return {
    config: (data.config ?? {}) as Record<string, unknown>,
    secrets: (data.secrets ?? { token: 'BUDGET_SECRET_CANARY' }) as Record<string, string>,
    partition: (data.partition ?? {}) as Record<string, unknown>,
    response: data.response ?? {},
    headers: (data.headers ?? {}) as Record<string, string>,
  }
}

async function evaluateTemplate(
  payload: ExpressionBudgetPayload,
): Promise<{ status: 'ok' | 'parse_error'; error?: string }> {
  if (payload.mode === 'records') {
    const tpl = Template.parse(payload.expr, RECORDS_LIMITS)
    if ('error' in tpl) return { status: 'parse_error', error: tpl.error }
    const input = buildInput(payload.input)
    await tpl.records(
      {
        config: input.config,
        partition: input.partition,
        response: input.response,
        headers: input.headers,
      },
      'streams.x.records',
      input.secrets,
    )
    return { status: 'ok' }
  }
  const tpl = Template.parse(payload.expr, EXPRESSION_LIMITS)
  if ('error' in tpl) return { status: 'parse_error', error: tpl.error }
  if (payload.mode === 'parseOnly') return { status: 'ok' }
  const input = buildInput(payload.input)
  switch (payload.mode) {
    case 'value':
      await tpl.value(input, 'budget.site')
      return { status: 'ok' }
    case 'compute':
      await tpl.compute(input, 'budget.site')
      return { status: 'ok' }
    case 'render':
      await tpl.render(input, 'budget.site')
      return { status: 'ok' }
  }
}

async function runPayload(payload: ExpressionBudgetPayload): Promise<ExpressionBudgetOutcome> {
  const started = performance.now()
  const memBefore = process.memoryUsage().rss
  try {
    const outcome = await evaluateTemplate(payload)
    return {
      ...outcome,
      totalMs: performance.now() - started,
      rssDeltaMb: measureRssDeltaMb(memBefore),
    }
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    return {
      status: 'error',
      totalMs: performance.now() - started,
      rssDeltaMb: measureRssDeltaMb(memBefore),
      error: msg.slice(0, 300),
    }
  }
}

if (import.meta.main) {
  const raw = process.argv[2]
  if (!raw) process.exit(2)
  const payload = JSON.parse(raw) as ExpressionBudgetPayload
  const outcome = await runPayload(payload)
  process.stdout.write(`${JSON.stringify(outcome)}\n`)
}
