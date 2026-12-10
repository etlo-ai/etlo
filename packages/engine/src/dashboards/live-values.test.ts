import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { BlockDef, DashboardDef } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, onceForAllTests, workspaceOf } from '../testing/harness.ts'
import { checkLiveValues, liveValueWidgetIds } from './live-values.ts'
import type { WidgetResult } from './widgets.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine())

const DAYS = "with days as (select date '2026-11-01' + i::integer as d from range(30) t(i))"

const revenue: BlockDef = {
  id: 'revenue',
  title: 'Revenue',
  type: 'kpi',
  sql: `${DAYS} select (select count(*) from days where {{period: d}}) as value, (select count(*) from days where {{period.previous: d}}) as previous`,
}

const byRegion: BlockDef = {
  id: 'by_region',
  title: 'By region',
  type: 'table',
  sql: `select 'EMEA' as region, 5 as total, 6 as "Total Revenue"`,
}

function withSummary(id: string, markdown: string, blocks: BlockDef[] = [revenue, byRegion]): DashboardDef {
  return {
    id,
    title: 'Summary board',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' }],
    blocks: [{ id: 'summary', type: 'text', markdown }, ...blocks],
  }
}

async function unresolvedAtSave(dashboard: DashboardDef) {
  const engine = await sharedEngine()
  const saved = await engine.saveDashboard(owner, dashboard)
  if (!saved.result.saved) throw new Error(`Refused: ${JSON.stringify(saved.result.errors)}`)
  return saved.result.unresolved
}

describe("a save's live values", () => {
  test('a dashboard whose live values all resolve saves with an empty list', async () => {
    const markdown = [
      '## Summary',
      'Revenue is {{revenue.value}} ({{revenue.change}} vs {{revenue.comparison}}) over {{period}};',
      '{{by_region.region: first}} leads with {{by_region.total: first}}.',
    ].join('\n')
    expect(await unresolvedAtSave(withSummary('resolving', markdown))).toEqual([])
  })

  test('an unknown widget is reported with the widgets the dashboard has, and the dashboard is saved', async () => {
    const engine = await sharedEngine()
    expect(await unresolvedAtSave(withSummary('unknown_widget', 'Up {{nope.value}}'))).toEqual([
      {
        block: 'summary',
        liveValue: '{{nope.value}}',
        missing: 'No widget "nope" on this dashboard; its widgets are revenue and by_region',
        validNames: ['revenue', 'by_region'],
      },
    ])
    expect(await workspaceOf(engine).dashboard('unknown_widget')).toBeDefined()
  })

  test("an unknown column is reported with the widget's columns", async () => {
    expect(await unresolvedAtSave(withSummary('unknown_column', 'Up {{revenue.total}}'))).toEqual([
      {
        block: 'summary',
        liveValue: '{{revenue.total}}',
        missing: 'Revenue has no column "total"; its columns are value and previous',
        validNames: ['value', 'previous'],
      },
    ])
  })

  test("an unknown filter is reported with the dashboard's filters", async () => {
    expect(await unresolvedAtSave(withSummary('unknown_filter', 'In {{region}}'))).toEqual([
      {
        block: 'summary',
        liveValue: '{{region}}',
        missing: 'No filter "region" on this dashboard; its only filter is period',
        validNames: ['period'],
      },
    ])
  })

  test("change without previous is reported with the widget's columns", async () => {
    expect(await unresolvedAtSave(withSummary('no_previous', 'Up {{by_region.change}}'))).toEqual([
      {
        block: 'summary',
        liveValue: '{{by_region.change}}',
        missing:
          'By region has no change: a change needs the columns value and previous, and its columns are region, total and Total Revenue',
        validNames: ['region', 'total'],
      },
    ])
  })

  test('comparison without a placeholder is reported with the widgets whose query has one', async () => {
    expect(await unresolvedAtSave(withSummary('no_placeholder', 'vs {{by_region.comparison}}'))).toEqual([
      {
        block: 'summary',
        liveValue: '{{by_region.comparison}}',
        missing:
          "By region's query compares with no period; write {{period.previous: <date column>}} or {{period.year_ago: <date column>}} in it, or read a widget that compares: revenue",
        validNames: ['revenue'],
      },
    ])
  })

  test("a column that is not a plain identifier is reported with the widget's readable columns", async () => {
    const unresolved = await unresolvedAtSave(withSummary('quoted', 'Up {{by_region."Total Revenue"}}'))
    expect(unresolved).toEqual([
      {
        block: 'summary',
        liveValue: '{{by_region."Total Revenue"}}',
        missing: expect.stringContaining('alias the column'),
        validNames: ['region', 'total'],
      },
    ])
  })

  test('a text block holding \\{\\{ reports nothing, and one without live values saves as before', async () => {
    const engine = await sharedEngine()
    expect(await unresolvedAtSave(withSummary('escaped', 'Write \\{\\{period}} in widget SQL'))).toEqual([])
    const saved = await engine.saveDashboard(owner, withSummary('plain', 'Just words'))
    expect(saved.result).toEqual({
      saved: true,
      dashboard: 'plain',
      blocks: 3,
      liveValues: [],
      unresolved: [],
    })
  })

  test('the errors that refuse a save still refuse it', async () => {
    const engine = await sharedEngine()
    const failing: BlockDef = { id: 'bad', title: 'Bad', type: 'kpi', sql: 'select * from models.nope' }
    const saved = await engine.saveDashboard(owner, withSummary('refused', 'Up {{nope.value}}', [failing]))
    expect(saved.result.saved).toBe(false)
    expect(!saved.result.saved && saved.result.errors.map((error) => error.widget)).toEqual(['bad'])
    expect(await workspaceOf(engine).dashboard('refused')).toBeUndefined()
  })
})

describe("a draft edit's live values", () => {
  test('removing a widget a sentence reads is applied and reported', async () => {
    const engine = await sharedEngine()
    await unresolvedAtSave(withSummary('draft_remove', 'Up {{revenue.value}}, {{revenue.change}}'))

    const outcome = await engine.editDashboardDraft(owner, 'draft_remove', { kind: 'remove', id: 'revenue' })

    if (!outcome.applied) throw new Error(`Refused: ${JSON.stringify(outcome.errors)}`)
    expect(outcome.unresolved.map((item) => [item.liveValue, item.missing])).toEqual([
      ['{{revenue.value}}', 'No widget "revenue" on this dashboard; its widgets are by_region'],
      ['{{revenue.change}}', 'No widget "revenue" on this dashboard; its widgets are by_region'],
    ])
    const draft = await engine.dashboardDraft(owner, 'draft_remove')
    expect(draft.dashboard.blocks.map((block) => block.id)).toEqual(['summary', 'by_region'])
  })

  test('the errors that refuse an edit still refuse it', async () => {
    const engine = await sharedEngine()
    await unresolvedAtSave(withSummary('draft_refused', 'Up {{revenue.value}}'))

    const outcome = await engine.editDashboardDraft(owner, 'draft_refused', {
      kind: 'update',
      id: 'revenue',
      set: { sql: 'select * from models.nope' },
    })

    expect(outcome.applied).toBe(false)
  })

  test('saving the draft reports what it leaves unresolved, and saves', async () => {
    const engine = await sharedEngine()
    await unresolvedAtSave(withSummary('draft_save', 'Up {{revenue.value}}'))
    await engine.editDashboardDraft(owner, 'draft_save', { kind: 'remove', id: 'revenue' })

    const saved = await engine.saveDashboardDraft(owner, 'draft_save')

    if (!saved.saved) throw new Error(`Refused: ${JSON.stringify(saved.errors)}`)
    expect(saved.unresolved.map((item) => item.liveValue)).toEqual(['{{revenue.value}}'])
    expect(saved.dashboard.blocks.map((block) => block.id)).toEqual(['summary', 'by_region'])
  })
})

describe("an in-place text edit's live values", () => {
  test('are reported beside the saved dashboard', async () => {
    const engine = await sharedEngine()
    await unresolvedAtSave(withSummary('in_place', 'Up {{revenue.value}}'))

    const edited = await engine.editTextBlock(owner, 'in_place', 'summary', {
      markdown: 'Up {{revenue.value}} in {{region}}',
    })

    expect(edited.unresolved.map((item) => item.liveValue)).toEqual(['{{region}}'])
    expect(edited.result.blocks[0]).toMatchObject({
      id: 'summary',
      type: 'text',
      markdown: 'Up {{revenue.value}} in {{region}}',
    })
  })
})

describe('the live values of the text a call writes', () => {
  beforeEach(() => setSystemTime(new Date('2026-11-25T12:00:00Z')))
  afterEach(() => setSystemTime())

  const money: BlockDef = {
    id: 'money',
    title: 'Money',
    type: 'kpi',
    format: 'currency',
    sql: `select 48213.5::double as value, 43000 as previous from (select date '2026-11-01' as d) where {{period.previous: d}} or true`,
  }

  async function draftOf(id: string, blocks: BlockDef[] = [money, byRegion]) {
    const engine = await sharedEngine()
    await unresolvedAtSave({ ...withSummary(id, 'Summary', blocks) })
    return engine
  }

  test('a text block written with resolving live values comes back with each one resolved, raw', async () => {
    const engine = await draftOf('written_resolving')
    const markdown =
      '{{money.value}} ({{money.change}} vs {{money.comparison}}); {{by_region.region: first}} leads in {{period}}'

    const outcome = await engine.editDashboardDraft(
      owner,
      'written_resolving',
      { kind: 'update', id: 'summary', set: { markdown } },
      { unresolvedWritten: 'refuse' },
    )

    if (!outcome.applied) throw new Error(`Refused: ${JSON.stringify(outcome.errors)}`)
    const comparison = { kind: 'previous' as const, from: '2026-09-27', to: '2026-10-27' }
    expect(outcome.liveValues).toEqual([
      { block: 'summary', liveValue: '{{money.value}}', state: 'value', value: 48213.5, format: 'currency' },
      {
        block: 'summary',
        liveValue: '{{money.change}}',
        state: 'change',
        value: 48213.5,
        previous: 43000,
        format: 'currency',
        comparison,
      },
      { block: 'summary', liveValue: '{{money.comparison}}', state: 'comparison', ...comparison },
      {
        block: 'summary',
        liveValue: '{{by_region.region: first}}',
        state: 'value',
        value: 'EMEA',
        format: 'plain',
      },
      { block: 'summary', liveValue: '{{period}}', state: 'filter', value: 'last_30_days' },
    ])
    expect(outcome.unresolved).toEqual([])
    const draft = await engine.dashboardDraft(owner, 'written_resolving')
    expect(draft.dashboard.blocks[0]).toMatchObject({ id: 'summary', markdown })
  })

  test("a text block written with an unknown column is refused with the widget's columns, and the draft stays", async () => {
    const engine = await draftOf('written_unknown')

    const outcome = await engine.editDashboardDraft(
      owner,
      'written_unknown',
      { kind: 'add', block: { id: 'note', type: 'text', markdown: 'Up {{money.total}}' } },
      { unresolvedWritten: 'refuse' },
    )

    expect(outcome).toEqual({
      applied: false,
      errors: [
        {
          widget: 'note',
          error:
            'The live value {{money.total}} doesn\'t resolve: Money has no column "total"; its columns are value and previous',
        },
      ],
    })
    const draft = await engine.dashboardDraft(owner, 'written_unknown')
    expect(draft.dashboard.blocks.map((block) => block.id)).toEqual(['summary', 'money', 'by_region'])
  })

  test('removing a widget another text block reads is applied, and the result names the block and the live value', async () => {
    const engine = await draftOf('written_elsewhere')
    await engine.editDashboardDraft(
      owner,
      'written_elsewhere',
      { kind: 'update', id: 'summary', set: { markdown: 'Up {{money.change}}' } },
      { unresolvedWritten: 'refuse' },
    )

    const outcome = await engine.editDashboardDraft(
      owner,
      'written_elsewhere',
      { kind: 'remove', id: 'money' },
      { unresolvedWritten: 'refuse' },
    )

    expect(outcome).toMatchObject({
      applied: true,
      liveValues: [],
      unresolved: [
        {
          block: 'summary',
          liveValue: '{{money.change}}',
          missing: 'No widget "money" on this dashboard; its widgets are by_region',
          validNames: ['by_region'],
        },
      ],
    })
  })

  test('a save refuses a live value that does not resolve in a text block it adds or changes, and saves nothing', async () => {
    const engine = await sharedEngine()
    const dashboard = withSummary('save_written', 'Up {{money.total}}', [money])

    const saved = await engine.saveDashboard(owner, dashboard, { unresolvedWritten: 'refuse' })

    expect(saved.result).toEqual({
      saved: false,
      errors: [
        {
          widget: 'summary',
          error:
            'The live value {{money.total}} doesn\'t resolve: Money has no column "total"; its columns are value and previous',
        },
      ],
    })
    expect(await workspaceOf(engine).dashboard('save_written')).toBeUndefined()
  })

  test('a save that removes a widget a kept text block reads is saved, and names the block and the live value', async () => {
    const engine = await sharedEngine()
    const before = withSummary('save_elsewhere', 'Up {{money.value}}', [money, byRegion])
    await engine.saveDashboard(owner, before, { unresolvedWritten: 'refuse' })

    const saved = await engine.saveDashboard(
      owner,
      { ...before, blocks: before.blocks.filter((block) => block.id !== 'money') },
      { unresolvedWritten: 'refuse' },
    )

    expect(saved.result).toMatchObject({
      saved: true,
      liveValues: [],
      unresolved: [{ block: 'summary', liveValue: '{{money.value}}', validNames: ['by_region'] }],
    })
  })

  test('a refusal names what would have been valid: the columns that can be read, the widgets that compare', async () => {
    const engine = await sharedEngine()
    const errorsOf = async (id: string, markdown: string) => {
      const saved = await engine.saveDashboard(owner, withSummary(id, markdown), {
        unresolvedWritten: 'refuse',
      })
      return saved.result.saved ? [] : saved.result.errors.map((error) => error.error)
    }

    expect(await errorsOf('refuse_quoted', 'Up {{by_region."Total Revenue"}}')).toEqual([
      expect.stringMatching(/alias the column.*can read are region and total$/),
    ])
    expect(await errorsOf('refuse_comparison', 'vs {{by_region.comparison}}')).toEqual([
      expect.stringMatching(/read a widget that compares: revenue$/),
    ])
  })

  test('a save lists what each live value of the text it wrote resolved to', async () => {
    const engine = await sharedEngine()
    const dashboard = withSummary('save_resolving', 'Up {{money.value}}', [money])

    const saved = await engine.saveDashboard(owner, dashboard, { unresolvedWritten: 'refuse' })

    expect(saved.result).toMatchObject({
      saved: true,
      liveValues: [
        {
          block: 'summary',
          liveValue: '{{money.value}}',
          state: 'value',
          value: 48213.5,
          format: 'currency',
        },
      ],
      unresolved: [],
    })
  })

  test('resolves structured select filter defaults ({ exclude } and [null]) in live values', async () => {
    const engine = await sharedEngine()
    const dashboard: DashboardDef = {
      id: 'structured_filter_live',
      title: 'Structured filter live',
      filters: [
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          multiple: true,
          options: ['EMEA', 'Test'],
          default: { exclude: ['Test'] },
        },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          options: ['Ada'],
          default: [null],
        },
      ],
      blocks: [{ id: 'summary', type: 'text', markdown: 'Regions: {{region}}; Owner: {{owner}}' }, byRegion],
    }

    const saved = await engine.saveDashboard(owner, dashboard, { unresolvedWritten: 'refuse' })
    expect(saved.result).toMatchObject({
      saved: true,
      liveValues: [
        { block: 'summary', liveValue: '{{region}}', state: 'filter', value: { exclude: ['Test'] } },
        { block: 'summary', liveValue: '{{owner}}', state: 'filter', value: [null] },
      ],
      unresolved: [],
    })
  })
})

describe('the format a live value is reported in is the one the app prints it in', () => {
  function resultOf(id: string, rows: Record<string, unknown>[]): WidgetResult {
    const columns = Object.keys(rows[0] ?? {}).map((name) => ({
      name,
      type: 'DOUBLE',
      kind: 'number' as const,
    }))
    return {
      id,
      result: { columns, rows },
      error: null,
      cached: false,
      computedAt: null,
      durationMs: null,
      dependencies: [],
      filters: [],
      grain: null,
      grainFilter: null,
      grainColumn: null,
      comparison: null,
      breakdown: null,
      ignoresFilters: false,
    }
  }

  async function reported(widget: BlockDef, rows: Record<string, unknown>[]) {
    const markdown = `{{${widget.id}.value}} {{${widget.id}.change}}`
    const outcome = await checkLiveValues(
      withSummary('reported', markdown, [widget]),
      [resultOf(widget.id, rows)],
      {
        mask: async (texts) => texts,
        written: ['summary'],
        unresolvedWritten: 'refuse',
      },
    )
    return outcome.liveValues.map((item) => ('format' in item ? [item.state, item.format] : [item.state]))
  }

  const rates: BlockDef = { id: 'rates', title: 'Rates', type: 'table', format: 'percent', sql: '' }
  const share: BlockDef = { id: 'share', title: 'Share', type: 'kpi', format: 'percent', sql: '' }

  test("a table's value and its change take the widget's format only where the table prints the value with it", async () => {
    expect(await reported(rates, [{ value: 0.12, previous: 0.1 }])).toEqual([
      ['value', 'plain'],
      ['change', 'plain'],
    ])
    expect(await reported({ ...rates, y: 'value' }, [{ value: 0.12, previous: 0.1 }])).toEqual([
      ['value', 'percent'],
      ['change', 'percent'],
    ])
  })

  test('an earlier value of zero has a change in points only where the value prints as a percent', async () => {
    expect(await reported(rates, [{ value: 0.12, previous: 0 }])).toEqual([['value', 'plain'], ['no-value']])
    expect(await reported(share, [{ value: 0.12, previous: 0 }])).toEqual([
      ['value', 'percent'],
      ['change', 'percent'],
    ])
  })
})

describe('liveValueWidgetIds', () => {
  test('lists unique widget ids referenced across text blocks and skips filters, code, and widgetless expressions', () => {
    const dashboard: DashboardDef = {
      id: 'refs',
      title: 'Refs',
      blocks: [
        {
          id: 't1',
          type: 'text',
          markdown:
            '{{revenue.value}} {{revenue.change}} {{period}} `{{ignored.value}}` \\{\\{escaped.value}} {{}}',
        },
        revenue,
        {
          id: 't2',
          type: 'text',
          markdown: '{{by_region.comparison}} {{by_region."Total Revenue"}} {{other.value: bogus}}',
        },
      ],
    }

    expect(liveValueWidgetIds(dashboard)).toEqual(['revenue', 'by_region', 'other'])
  })
})
