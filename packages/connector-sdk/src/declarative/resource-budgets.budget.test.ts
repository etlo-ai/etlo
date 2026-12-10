import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { ExpressionBudgetOutcome, ExpressionBudgetPayload } from './resource-budget-worker.ts'

const WORKER = fileURLToPath(new URL('./resource-budget-worker.ts', import.meta.url))
const MAX_RSS_MB = 128
const MAX_EXEC_MS = 500
const CHILD_TIMEOUT_MS = 1200

type ProbeResult =
  | (ExpressionBudgetOutcome & { wallMs: number })
  | { status: 'timeout' | 'crashed'; wallMs: number; exitCode: number | null }

function runBudgetProbe(payload: ExpressionBudgetPayload): ProbeResult {
  const started = performance.now()
  const proc = spawnSync(process.execPath, ['run', WORKER, JSON.stringify(payload)], {
    timeout: CHILD_TIMEOUT_MS,
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
  })
  const wallMs = Math.round(performance.now() - started)
  if (proc.error && (proc.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    return { status: 'timeout', wallMs, exitCode: proc.status }
  }
  if (proc.status !== 0) {
    return { status: 'crashed', wallMs, exitCode: proc.status }
  }
  const parsed = JSON.parse(proc.stdout.trim()) as ExpressionBudgetOutcome
  return { ...parsed, wallMs }
}

function assertWithinBudget(result: ProbeResult) {
  expect(result.status).not.toBe('timeout')
  expect(result.status).not.toBe('crashed')
  if (result.status !== 'ok' && result.status !== 'error' && result.status !== 'parse_error') return
  expect(result.error ?? '').not.toContain('Out of memory')
  expect(result.totalMs).toBeLessThan(MAX_EXEC_MS)
  expect(result.rssDeltaMb).toBeLessThan(MAX_RSS_MB)
}

describe('JSONata subprocess resource-budget probes', () => {
  test('legitimate heavy expressions stay within CPU and RSS budgets', () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ id: i, amount: i * 3, group: i % 5 }))
    const res = runBudgetProbe({
      expr: '{{ response.items[amount > 100].{"id": id, "total": amount * 2} }}',
      mode: 'records',
      useRecordsLimits: true,
      input: { response: { items } },
    })
    expect(res.status).toBe('ok')
    assertWithinBudget(res)
  })

  test('already-guarded range and recursion bombs fail cleanly within budget', () => {
    for (const expr of [
      '{{ [1..10000000] }}',
      '{{ ($f := function($n){ $n > 0 ? $f($n - 1) : 0 }; $f(1000000)) }}',
      '{{ $reduce([1..30], function($a, $n){ $a & $a }, "xxxx") }}',
    ]) {
      const res = runBudgetProbe({ expr, mode: 'value' })
      expect(res.status).toBe('error')
      assertWithinBudget(res)
    }
  })

  test.failing('$pad multi-char blowup stays within RSS and wall-clock budgets', () => {
    const res = runBudgetProbe({
      expr: "{{ $pad('', 100000, $pad('', 10000, 'x')) }}",
      mode: 'value',
    })
    assertWithinBudget(res)
  })

  test.failing(
    '$replace quadratic expansion fails via sandbox text limit instead of JS Out of memory',
    () => {
      const res = runBudgetProbe({
        expr: "{{ $replace($pad('', 50000, 'a'), 'a', $pad('', 500000, 'b')) }}",
        mode: 'value',
      })
      assertWithinBudget(res)
    },
  )

  test.failing('object DAG explosion in plainJson stays within RSS and wall-clock budgets', () => {
    const expr =
      "{{ ($a := {'x': 1}; $b := {'l':$a,'r':$a}; $c := {'l':$b,'r':$b}; $d := {'l':$c,'r':$c}; $e := {'l':$d,'r':$d}; $f := {'l':$e,'r':$e}; $g := {'l':$f,'r':$f}; $h := {'l':$g,'r':$g}; $i := {'l':$h,'r':$h}; $j := {'l':$i,'r':$i}; $k := {'l':$j,'r':$j}; $l := {'l':$k,'r':$k}; $m := {'l':$l,'r':$l}; $n := {'l':$m,'r':$m}; $o := {'l':$n,'r':$n}; $p := {'l':$o,'r':$o}; $q := {'l':$p,'r':$p}; $r := {'l':$q,'r':$q}; $s := {'l':$r,'r':$r}; $t := {'l':$s,'r':$s}; $u := {'l':$t,'r':$t}; $v := {'l':$u,'r':$u}; $w := {'l':$v,'r':$v}; $x := {'l':$w,'r':$w}; $x) }}"
    const res = runBudgetProbe({ expr, mode: 'value' })
    assertWithinBudget(res)
  })

  test.failing('chained Elvis ?: parse stays within wall-clock and RSS budgets', () => {
    const expr = `{{ ${'('.repeat(24)}config.a${' ?: 1)'.repeat(24)} }}`
    const res = runBudgetProbe({ expr, mode: 'parseOnly' })
    assertWithinBudget(res)
  })
})
