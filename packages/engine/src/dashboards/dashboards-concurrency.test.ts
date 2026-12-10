import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UTC } from '@etlo/calendar'
import { runMomentAt } from '../shared/clock.ts'
import type { DashboardDef, TextBlockDef, WidgetDef } from '../shared/types.ts'
import { cleanup, demoEngine, owner, workspaceOf } from '../testing/harness.ts'
import { computeKeyedWidgets } from './dashboards.ts'
import { filterOptions } from './filter-options.ts'
import { w } from './dashboards-fixtures.ts'
import type { WidgetCache } from './widgets.ts'

afterEach(cleanup)

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const clock = () => runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
const emptyRevisions = { all: () => Promise.resolve(new Map<string, number>()) }

const textBlock = (id: string, markdown: string): TextBlockDef => ({
  id,
  type: 'text',
  markdown,
})

function widgetResultFor(widget: WidgetDef, value: number) {
  return {
    widget: {
      id: widget.id,
      result: { columns: [{ name: 'value', type: 'INTEGER', kind: 'number' as const }], rows: [{ value }] },
      error: null,
      cached: false,
      computedAt: '2026-10-23T12:00:00.000Z',
      durationMs: 1,
      dependencies: [],
      filters: [],
      grain: null,
      grainFilter: null,
      grainColumn: null,
      comparison: null,
      breakdown: null,
      ignoresFilters: false,
    },
    reading: { tables: new Map<string, number>(), clockBucket: null, timezone: UTC },
  }
}

describe('parallel dashboard widget execution', () => {
  test('computeKeyedWidgets runs up to 4 widgets concurrently and returns results in exact block order', async () => {
    const dashboard: DashboardDef = {
      id: 'parallel',
      title: 'Parallel',
      blocks: [
        textBlock('intro', '## Header'),
        w('w1', 'kpi', { sql: 'select 1 as value' }),
        w('w2', 'kpi', { sql: 'select 2 as value' }),
        textBlock('mid', 'Middle note'),
        w('w3', 'kpi', { sql: 'select 3 as value' }),
        w('w4', 'kpi', { sql: 'select 4 as value' }),
        w('w5', 'kpi', { sql: 'select 5 as value' }),
        w('w6', 'kpi', { sql: 'select 6 as value' }),
      ],
    }

    const gates = new Map<string, Deferred<Awaited<ReturnType<WidgetCache['runWidget']>>>>()
    const started: string[] = []
    let active = 0
    let peak = 0

    const cache: Pick<WidgetCache, 'runWidget'> = {
      async runWidget({ scope, widget }) {
        expect(scope).toEqual({ kind: 'dashboard', dashboardId: 'parallel' })
        started.push(widget.id)
        active++
        peak = Math.max(peak, active)
        const gate = deferred<Awaited<ReturnType<WidgetCache['runWidget']>>>()
        gates.set(widget.id, gate)
        try {
          return await gate.promise
        } finally {
          active--
        }
      },
    }

    const pending = computeKeyedWidgets(cache, emptyRevisions, clock, dashboard)
    await flushMicrotasks()

    expect(started).toEqual(['w1', 'w2', 'w3', 'w4'])
    expect(active).toBe(4)
    expect(peak).toBe(4)

    const widgetById = (id: string) => dashboard.blocks.find((block) => block.id === id) as WidgetDef

    gates.get('w4')!.resolve(widgetResultFor(widgetById('w4'), 40))
    await flushMicrotasks()
    expect(started).toEqual(['w1', 'w2', 'w3', 'w4', 'w5'])
    expect(active).toBe(4)
    expect(peak).toBe(4)

    gates.get('w2')!.resolve(widgetResultFor(widgetById('w2'), 20))
    await flushMicrotasks()
    expect(started).toEqual(['w1', 'w2', 'w3', 'w4', 'w5', 'w6'])
    expect(active).toBe(4)
    expect(peak).toBe(4)

    gates.get('w6')!.resolve(widgetResultFor(widgetById('w6'), 60))
    gates.get('w3')!.resolve(widgetResultFor(widgetById('w3'), 30))
    gates.get('w5')!.resolve(widgetResultFor(widgetById('w5'), 50))
    gates.get('w1')!.resolve(widgetResultFor(widgetById('w1'), 10))

    const results = await pending
    expect(results.map((entry) => entry.widget.id)).toEqual(['w1', 'w2', 'w3', 'w4', 'w5', 'w6'])
    expect(results.map((entry) => entry.widget.result?.rows[0]?.value)).toEqual([10, 20, 30, 40, 50, 60])
    expect(peak).toBe(4)
    expect(active).toBe(0)
  })

  test('a failing widget (compile error, query error, or cache rejection) does not prevent other widgets from returning', async () => {
    const dashboard: DashboardDef = {
      id: 'isolated',
      title: 'Isolated',
      filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }],
      blocks: [
        w('ok1', 'kpi', { sql: 'select 1 as value' }),
        w('bad_compile', 'kpi', { sql: 'select 1 as value where {{period: created_at}}' }),
        w('rejects', 'kpi', { sql: 'select 2 as value' }),
        w('query_error', 'kpi', { sql: 'select 3 as value' }),
        w('ok2', 'kpi', { sql: 'select 4 as value' }),
        w('ok3', 'kpi', { sql: 'select 5 as value' }),
      ],
    }

    const cache: Pick<WidgetCache, 'runWidget'> = {
      async runWidget({ widget }) {
        if (widget.id === 'rejects') throw new Error('cache read failed')
        if (widget.id === 'query_error') {
          return {
            widget: {
              ...widgetResultFor(widget, 0).widget,
              result: null,
              error: 'Binder Error: missing column',
            },
            reading: { tables: new Map<string, number>(), clockBucket: null, timezone: UTC },
          }
        }
        return widgetResultFor(widget, Number(widget.id.slice(2)))
      },
    }

    const results = await computeKeyedWidgets(cache, emptyRevisions, clock, dashboard, {
      period: 'not_a_period',
    })

    expect(results.map((entry) => entry.widget.id)).toEqual([
      'ok1',
      'bad_compile',
      'rejects',
      'query_error',
      'ok2',
      'ok3',
    ])
    expect(results[0]!.widget.error).toBeNull()
    expect(results[0]!.widget.result?.rows[0]?.value).toBe(1)
    expect(results[1]!.widget.error).toContain('Filter "period"')
    expect(results[1]!.key).toEqual({ kind: 'not-compiled' })
    expect(results[2]!.widget.error).toBe('cache read failed')
    expect(results[2]!.widget.result).toBeNull()
    expect(results[3]!.widget.error).toBe('Binder Error: missing column')
    expect(results[4]!.widget.error).toBeNull()
    expect(results[4]!.widget.result?.rows[0]?.value).toBe(2)
    expect(results[5]!.widget.error).toBeNull()
    expect(results[5]!.widget.result?.rows[0]?.value).toBe(3)
  })
})

function optionOutcome(values: string[]) {
  return {
    ok: true as const,
    result: {
      columns: [{ name: 'v', type: 'VARCHAR', kind: 'string' as const }],
      rows: values.map((v) => ({ v })),
    },
    cached: false,
    computedAt: '2026-10-23T12:00:00.000Z',
    durationMs: 1,
  }
}

describe('parallel select-filter options execution', () => {
  test('filterOptions runs up to 4 select-filter queries concurrently and preserves exact keyed map', async () => {
    const dashboard: DashboardDef = {
      id: 'filters',
      title: 'Filters',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'static_list', label: 'Static', type: 'select', options: ['a', { value: 'b', label: 'Bee' }] },
        { id: 'f1', label: 'F1', type: 'select', options: 'select 1' },
        { id: 'f2', label: 'F2', type: 'select', options: 'select 2' },
        { id: 'missing_opts', label: 'Missing', type: 'select' },
        { id: 'f3', label: 'F3', type: 'select', options: 'select 3' },
        { id: 'f4', label: 'F4', type: 'select', options: 'select 4' },
        { id: 'f5', label: 'F5', type: 'select', options: 'select 5' },
        { id: 'f6', label: 'F6', type: 'select', options: 'select 6' },
      ],
      blocks: [],
    }

    const gates = new Map<string, Deferred<Awaited<ReturnType<WidgetCache['filterOptions']>>>>()
    const started: string[] = []
    let active = 0
    let peak = 0

    const cache: Pick<WidgetCache, 'filterOptions'> = {
      async filterOptions({ filterId }) {
        started.push(filterId)
        active++
        peak = Math.max(peak, active)
        const gate = deferred<Awaited<ReturnType<WidgetCache['filterOptions']>>>()
        gates.set(filterId, gate)
        try {
          return await gate.promise
        } finally {
          active--
        }
      },
    }

    const pending = filterOptions(cache, emptyRevisions, clock, dashboard)
    await flushMicrotasks()

    expect(started).toEqual(['f1', 'f2', 'f3', 'f4'])
    expect(active).toBe(4)
    expect(peak).toBe(4)

    gates.get('f3')!.resolve(optionOutcome(['three']))
    await flushMicrotasks()
    expect(started).toEqual(['f1', 'f2', 'f3', 'f4', 'f5'])
    expect(active).toBe(4)

    gates.get('f1')!.resolve(optionOutcome(['one']))
    await flushMicrotasks()
    expect(started).toEqual(['f1', 'f2', 'f3', 'f4', 'f5', 'f6'])
    expect(active).toBe(4)

    gates.get('f6')!.resolve(optionOutcome(['six']))
    gates.get('f4')!.resolve(optionOutcome(['four']))
    gates.get('f2')!.resolve(optionOutcome(['two']))
    gates.get('f5')!.resolve(optionOutcome(['five']))

    const result = await pending
    expect(Object.keys(result)).toEqual(['static_list', 'f1', 'f2', 'missing_opts', 'f3', 'f4', 'f5', 'f6'])
    expect(result).toEqual({
      static_list: {
        options: [
          { value: 'a', label: 'a' },
          { value: 'b', label: 'Bee' },
        ],
        error: null,
      },
      f1: { options: [{ value: 'one', label: 'one' }], error: null },
      f2: { options: [{ value: 'two', label: 'two' }], error: null },
      missing_opts: { options: [], error: 'No options defined' },
      f3: { options: [{ value: 'three', label: 'three' }], error: null },
      f4: { options: [{ value: 'four', label: 'four' }], error: null },
      f5: { options: [{ value: 'five', label: 'five' }], error: null },
      f6: { options: [{ value: 'six', label: 'six' }], error: null },
    })
    expect(peak).toBe(4)
    expect(active).toBe(0)
  })

  test('a failing filter option (query error or cache rejection) does not prevent other options from returning', async () => {
    const dashboard: DashboardDef = {
      id: 'filter_errors',
      title: 'Filter Errors',
      filters: [
        { id: 'ok1', label: 'Ok1', type: 'select', options: 'select 1' },
        { id: 'rejects', label: 'Rejects', type: 'select', options: 'select 2' },
        { id: 'query_error', label: 'Error', type: 'select', options: 'select 3' },
        { id: 'ok2', label: 'Ok2', type: 'select', options: 'select 4' },
        { id: 'ok3', label: 'Ok3', type: 'select', options: 'select 5' },
      ],
      blocks: [],
    }

    const cache: Pick<WidgetCache, 'filterOptions'> = {
      async filterOptions({ filterId }) {
        if (filterId === 'rejects') throw new Error('options cache failed')
        if (filterId === 'query_error') {
          return {
            ok: false,
            error: 'Catalog Error: missing table',
          }
        }
        return optionOutcome([filterId])
      },
    }

    const result = await filterOptions(cache, emptyRevisions, clock, dashboard)
    expect(Object.keys(result)).toEqual(['ok1', 'rejects', 'query_error', 'ok2', 'ok3'])
    expect(result).toEqual({
      ok1: { options: [{ value: 'ok1', label: 'ok1' }], error: null },
      rejects: { options: [], error: 'options cache failed' },
      query_error: { options: [], error: 'Catalog Error: missing table' },
      ok2: { options: [{ value: 'ok2', label: 'ok2' }], error: null },
      ok3: { options: [{ value: 'ok3', label: 'ok3' }], error: null },
    })
  })
})

describe('real DuckDB read pool execution', () => {
  test('engine.dashboard and engine.filterOptions evaluate multiple queries concurrently, preserve order, and isolate SQL errors', async () => {
    const engine = await demoEngine()
    const parallelDashboard: DashboardDef = {
      id: 'parallel_real',
      title: 'Parallel real',
      filters: [
        { id: 'static_f', label: 'Static', type: 'select', options: ['x', 'y'] },
        {
          id: 'f_owners',
          label: 'Owners',
          type: 'select',
          options: 'select distinct owner from models.deals order by 1',
        },
        { id: 'f_broken', label: 'Broken', type: 'select', options: 'select missing_col from models.deals' },
        {
          id: 'f_stages',
          label: 'Stages',
          type: 'select',
          options: 'select distinct stage from models.deals order by 1',
        },
        {
          id: 'f_won',
          label: 'Won',
          type: 'select',
          options: 'select distinct is_won from models.deals order by 1',
        },
        {
          id: 'f_closed',
          label: 'Closed',
          type: 'select',
          options: 'select distinct is_closed from models.deals order by 1',
        },
      ],
      blocks: [
        textBlock('intro', '## Overview'),
        w('w1', 'kpi', { sql: 'select count(*) as value from models.deals' }),
        w('w2', 'kpi', { sql: 'select sum(amount) as value from models.deals where is_won' }),
        w('broken', 'kpi', { sql: 'select nonexistent_column as value from models.deals' }),
        w('w3', 'kpi', { sql: 'select count(*) as value from models.deals where not is_closed' }),
        w('w4', 'kpi', { sql: 'select count(distinct owner) as value from models.deals' }),
        w('w5', 'kpi', { sql: 'select count(distinct stage) as value from models.deals' }),
      ],
    }

    await writeFile(
      join(workspaceOf(engine).root, 'dashboards', 'parallel_real.json'),
      JSON.stringify(parallelDashboard),
    )

    const first = await engine.dashboard(owner, 'parallel_real')
    expect(first.widgets.map((widget) => widget.id)).toEqual(['w1', 'w2', 'broken', 'w3', 'w4', 'w5'])
    expect(first.widgets[2]!.error).toContain('nonexistent_column')
    expect(first.widgets[2]!.result).toBeNull()
    for (const index of [0, 1, 3, 4, 5]) {
      expect(first.widgets[index]!.error).toBeNull()
      expect(first.widgets[index]!.cached).toBe(false)
      expect(first.widgets[index]!.result!.rows[0]!.value).toBeGreaterThan(0)
    }

    const second = await engine.dashboard(owner, 'parallel_real')
    expect(second.widgets.map((widget) => widget.id)).toEqual(['w1', 'w2', 'broken', 'w3', 'w4', 'w5'])
    for (const index of [0, 1, 3, 4, 5]) {
      expect(second.widgets[index]!.cached).toBe(true)
      expect(second.widgets[index]!.result).toEqual(first.widgets[index]!.result)
    }

    const options = await engine.filterOptions(owner, 'parallel_real')
    expect(Object.keys(options)).toEqual([
      'static_f',
      'f_owners',
      'f_broken',
      'f_stages',
      'f_won',
      'f_closed',
    ])
    expect(options.static_f).toEqual({
      options: [
        { value: 'x', label: 'x' },
        { value: 'y', label: 'y' },
      ],
      error: null,
    })
    expect(options.f_broken!.error).toContain('missing_col')
    expect(options.f_broken!.options).toEqual([])
    for (const key of ['f_owners', 'f_stages', 'f_won', 'f_closed']) {
      expect(options[key]!.error).toBeNull()
      expect(options[key]!.options.length).toBeGreaterThan(0)
    }
  })
})
