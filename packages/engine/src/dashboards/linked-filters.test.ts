import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { UTC } from '@etlo/calendar'
import type { LocalTimeDefinition } from '../db/local-time.ts'
import { runMomentAt } from '../shared/clock.ts'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { cleanup, duckdbOf, metaOf, openTestEngine, owner, viewer } from '../testing/harness.ts'
import { computeFilterCapabilities } from './filter-capabilities.ts'
import { cachedFilterOptions, filterOptions } from './filter-options.ts'
import { filterDefinitionProblems } from './filters.ts'
import { WidgetCache } from './widgets.ts'

afterEach(cleanup)

async function setupLinkedEngine(clock = () => new Date('2026-03-15T12:00:00Z')) {
  const engine = await openTestEngine({ clock })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-03-10', 'EMEA', 'Ada', 'Enterprise', 1000.0),
      (2, date '2026-03-12', 'EMEA', 'Bea', 'SMB', 200.0),
      (3, date '2026-03-01', 'APAC', 'Cid', 'Enterprise', 5000.0),
      (4, date '2026-01-05', 'APAC', 'Dan', 'Enterprise', 800.0),
      (5, date '2026-03-14', cast(null as varchar), 'Eli', 'Midmarket', 300.0)
    ) t(id, closed_at, region, owner, segment, amount)`,
    { timeColumn: 'closed_at' },
  )
  return engine
}

describe('linked filter cycle validation', () => {
  test('allows linked select options DAGs and rejects self-references and multi-hop cycles', () => {
    const region: DashboardFilter = {
      id: 'region',
      label: 'Region',
      type: 'select',
      options: 'select distinct region from models.deals',
    }
    const country: DashboardFilter = {
      id: 'country',
      label: 'Country',
      type: 'select',
      options: 'select distinct country from models.deals where true [[and {{region: region}}]]',
    }
    const ownerFilter: DashboardFilter = {
      id: 'owner',
      label: 'Owner',
      type: 'select',
      options:
        'select distinct owner from models.deals where true [[and {{region: region}}]] [[and {{country: country}}]]',
    }
    expect(filterDefinitionProblems([region, country, ownerFilter])).toEqual([])

    const selfRef: DashboardFilter = {
      id: 'region',
      label: 'Region',
      type: 'select',
      options: 'select distinct region from models.deals where true [[and {{region: region}}]]',
    }
    expect(filterDefinitionProblems([selfRef])).toEqual([
      expect.stringContaining('region → region') as unknown as string,
    ])

    const cycRegion: DashboardFilter = {
      id: 'region',
      label: 'Region',
      type: 'select',
      options: 'select distinct region from models.deals where true [[and {{owner: owner}}]]',
    }
    const cycOwner: DashboardFilter = {
      id: 'owner',
      label: 'Owner',
      type: 'select',
      options: 'select distinct owner from models.deals where true [[and {{region: region}}]]',
    }
    const twoHop = filterDefinitionProblems([cycRegion, cycOwner])
    expect(twoHop).toHaveLength(1)
    expect(twoHop[0]).toContain('region → owner → region')

    const a: DashboardFilter = {
      id: 'a',
      label: 'A',
      type: 'select',
      options: 'select distinct a from t where true [[and {{b: b}}]]',
    }
    const b: DashboardFilter = {
      id: 'b',
      label: 'B',
      type: 'select',
      options: 'select distinct b from t where true [[and {{c: c}}]]',
    }
    const c: DashboardFilter = {
      id: 'c',
      label: 'C',
      type: 'select',
      options: 'select distinct c from t where true [[and {{a: a}}]]',
    }
    const threeHop = filterDefinitionProblems([a, b, c])
    expect(threeHop).toHaveLength(1)
    expect(threeHop[0]).toContain('a → b → c → a')
  })
})

describe('linked filter capabilities', () => {
  test('marks parent filter non-condition-capable when linked options SQL uses a bare placeholder', () => {
    const filters: DashboardFilter[] = [
      { id: 'region', label: 'Region', type: 'select', options: 'select distinct region from models.deals' },
      {
        id: 'owner_bare',
        label: 'Owner bare',
        type: 'select',
        options: 'select distinct owner from models.deals where true [[and region = {{region}}]]',
      },
      {
        id: 'segment',
        label: 'Segment',
        type: 'select',
        options: 'select distinct segment from models.deals',
      },
      {
        id: 'owner_bound',
        label: 'Owner bound',
        type: 'select',
        options: 'select distinct owner from models.deals where true [[and {{segment: segment}}]]',
      },
    ]

    const caps = computeFilterCapabilities(filters, [
      {
        id: 'total',
        title: 'Total',
        type: 'kpi',
        sql: 'select sum(amount) as value from models.deals where true [[and {{region: region}}]] [[and {{segment: segment}}]]',
      },
    ])

    expect(caps.region).toEqual({ supportsConditions: false })
    expect(caps.segment).toEqual({ supportsConditions: true })
  })
})

describe('linked filter save-time validation and dependency analysis', () => {
  test('saves valid linked options, resolves table dependencies, and rejects missing optional blocks or bad columns', async () => {
    const engine = await setupLinkedEngine()

    const missingOptional = await engine.saveDashboard(owner, {
      id: 'missing_opt',
      title: 'Missing Optional',
      filters: [
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          options: 'select distinct region from models.deals',
        },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          options: 'select distinct owner from models.deals where {{region: region}}',
        },
      ],
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select 1 as value' }],
    })
    expect(missingOptional.result.saved).toBe(false)
    if (!missingOptional.result.saved) {
      expect(missingOptional.result.errors[0]).toMatchObject({
        filter: 'owner',
        error: expect.stringContaining('no value and no default'),
      })
    }

    const danglingWhere = await engine.saveDashboard(owner, {
      id: 'dangling',
      title: 'Dangling Where',
      filters: [
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          options: 'select distinct region from models.deals',
        },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          options: 'select distinct owner from models.deals where [[{{region: region}}]]',
        },
      ],
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select 1 as value' }],
    })
    expect(danglingWhere.result.saved).toBe(false)
    if (!danglingWhere.result.saved) {
      expect(danglingWhere.result.errors[0]).toMatchObject({
        filter: 'owner',
        error: expect.stringContaining('With parent filters empty'),
      })
    }

    const badColumn = await engine.saveDashboard(owner, {
      id: 'bad_col',
      title: 'Bad Column',
      filters: [
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          options: 'select distinct region from models.deals',
        },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          options: 'select distinct owner from models.deals where true [[and {{region: no_such_col}}]]',
        },
      ],
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select 1 as value' }],
    })
    expect(badColumn.result.saved).toBe(false)
    if (!badColumn.result.saved) {
      expect(badColumn.result.errors[0]).toMatchObject({
        filter: 'owner',
        error: expect.stringContaining('no_such_col'),
      })
    }

    const withDefaultParent = await engine.saveDashboard(owner, {
      id: 'default_parent',
      title: 'Default Parent',
      filters: [
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          default: 'EMEA',
          options: 'select distinct region from models.deals',
        },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          options: 'select distinct owner from models.deals where {{region: region}}',
        },
      ],
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select 1 as value' }],
    })
    expect(withDefaultParent.result.saved).toBe(true)

    const valid = await engine.saveDashboard(owner, {
      id: 'linked_deps',
      title: 'Linked Deps',
      filters: [
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          options: 'select distinct region from models.deals',
        },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          options: 'select distinct owner from models.deals where true [[and {{region: region}}]]',
        },
      ],
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select 1 as value' }],
    })
    expect(valid.result.saved).toBe(true)
    const read = await engine.dashboard(viewer, 'linked_deps')
    expect(read.tables).toContain('models.deals')

    const excludeDefaultWithBare = await engine.saveDashboard(owner, {
      id: 'exclude_bare',
      title: 'Exclude Bare',
      filters: [
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          default: { exclude: ['EMEA'] },
          options: 'select distinct region from models.deals',
        },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          options: 'select distinct owner from models.deals where true [[and region = {{region}}]]',
        },
      ],
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select 1 as value' }],
    })
    expect(excludeDefaultWithBare.result.saved).toBe(false)
    if (!excludeDefaultWithBare.result.saved) {
      expect(excludeDefaultWithBare.result.errors[0]).toMatchObject({
        filter: 'owner',
        error: expect.stringContaining('cannot exclude values with bare {{region}}'),
      })
    }

    const literalBrackets = await engine.saveDashboard(owner, {
      id: 'literal_brackets',
      title: 'Literal Brackets',
      filters: [
        {
          id: 'tag',
          label: 'Tag',
          type: 'select',
          options: "select 'A]]B' as value",
        },
      ],
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select 1 as value' }],
    })
    expect(literalBrackets.result.saved).toBe(true)
    const bracketOpts = await engine.filterOptions(viewer, 'literal_brackets')
    expect(bracketOpts.tag).toEqual({ options: [{ value: 'A]]B', label: 'A]]B' }], error: null })
  })
})

describe('linked filter options evaluation and scoped caching', () => {
  test('compiles linked options SQL against select (include/exclude/(none)), text, number, and date_range parents', async () => {
    const engine = await setupLinkedEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'linked_eval',
      title: 'Linked Eval',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          multiple: true,
          options: 'select distinct region from models.deals order by region nulls last',
        },
        { id: 'seg_search', label: 'Segment search', type: 'text' },
        { id: 'min_amount', label: 'Min amount', type: 'number' },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          multiple: true,
          options:
            'select distinct owner from models.deals where {{period: closed_at}} [[and {{region: region}}]] [[and {{seg_search: segment}}]] [[and {{min_amount: amount}}]] order by owner',
        },
      ],
      blocks: [
        {
          id: 'total',
          title: 'Total',
          type: 'kpi',
          sql: 'select coalesce(sum(amount), 0) as value from models.deals where {{period: closed_at}} [[and {{region: region}}]] [[and {{seg_search: segment}}]] [[and {{min_amount: amount}}]] [[and {{owner: owner}}]]',
        },
      ],
    })
    expect(saved.result.saved).toBe(true)

    const ownerValues = async (filters?: Record<string, unknown>) => {
      const opts = await engine.filterOptions(viewer, 'linked_eval', filters as never)
      expect(opts.owner?.error).toBeNull()
      return opts.owner!.options.map((o) => o.value)
    }

    expect(await ownerValues()).toEqual(['Ada', 'Bea', 'Cid', 'Dan', 'Eli'])
    expect(await ownerValues({ region: ['EMEA'] })).toEqual(['Ada', 'Bea'])
    expect(await ownerValues({ region: { exclude: ['EMEA'] } })).toEqual(['Cid', 'Dan', 'Eli'])
    expect(await ownerValues({ region: [null] })).toEqual(['Eli'])
    expect(await ownerValues({ region: { exclude: [null] } })).toEqual(['Ada', 'Bea', 'Cid', 'Dan'])
    expect(await ownerValues({ seg_search: { op: 'contains', value: 'ent' } })).toEqual(['Ada', 'Cid', 'Dan'])
    expect(await ownerValues({ min_amount: { op: 'gte', value: 1000 } })).toEqual(['Ada', 'Cid'])
    expect(await ownerValues({ period: 'last_30_days' })).toEqual(['Ada', 'Bea', 'Cid', 'Eli'])
    expect(await ownerValues({ period: 'last_30_days', region: ['APAC'] })).toEqual(['Cid'])
  })

  test('scopes cache keys to referenced parents, keys by today only for date_range parents, and keeps unlinked keys unparameterized', async () => {
    const engine = await setupLinkedEngine()
    const db = duckdbOf(engine)
    const meta = metaOf(engine)
    const localTime: LocalTimeDefinition = { kind: 'defined', timezone: UTC, weekStart: 'monday' }
    const cache = new WidgetCache(db, meta.widgetCache, () => localTime)
    const revisions = new Map([['models.deals', 1]])
    const revisionSource = { all: async () => revisions }

    const dashboard: DashboardDef = {
      id: 'scoped',
      title: 'Scoped',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
        {
          id: 'segment',
          label: 'Segment',
          type: 'select',
          options: 'select distinct segment from models.deals order by segment',
        },
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          options: 'select distinct region from models.deals order by region nulls last',
        },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          options:
            'select distinct owner from models.deals where true [[and {{region: region}}]] order by owner',
        },
        {
          id: 'dated_owner',
          label: 'Dated owner',
          type: 'select',
          options:
            'select distinct owner from models.deals where {{period: closed_at}} [[and {{region: region}}]] order by owner',
        },
      ],
      blocks: [],
    }

    let now = new Date('2026-03-15T12:00:00Z')
    const clock = () => runMomentAt(now, UTC)
    const selectSpy = spyOn(db, 'select')

    const first = await filterOptions(cache, revisionSource, clock, dashboard, { region: 'EMEA' })
    expect(first.owner?.options.map((o) => o.value)).toEqual(['Ada', 'Bea'])
    const initialCalls = selectSpy.mock.calls.length
    expect(initialCalls).toBe(4)

    expect(meta.widgetCache.refs()).toContain('scoped/filter:segment')
    expect(meta.widgetCache.refs()).toContain('scoped/filter:region')
    expect(meta.widgetCache.refs().some((r) => r.startsWith('scoped/filter:owner#'))).toBe(true)
    expect(meta.widgetCache.refs().some((r) => r.startsWith('scoped/filter:dated_owner#'))).toBe(true)

    const cachedSame = await cachedFilterOptions(cache, revisions, clock, dashboard, {
      region: 'EMEA',
      segment: 'Enterprise',
    })
    expect(cachedSame?.owner?.options.map((o) => o.value)).toEqual(['Ada', 'Bea'])
    expect(selectSpy.mock.calls.length).toBe(initialCalls)

    const afterUnrelated = await filterOptions(cache, revisionSource, clock, dashboard, {
      region: 'EMEA',
      segment: 'SMB',
    })
    expect(afterUnrelated.owner?.options.map((o) => o.value)).toEqual(['Ada', 'Bea'])
    expect(selectSpy.mock.calls.length).toBe(initialCalls)

    expect(await cachedFilterOptions(cache, revisions, clock, dashboard, { region: 'APAC' })).toBeNull()

    const apac = await filterOptions(cache, revisionSource, clock, dashboard, { region: 'APAC' })
    expect(apac.owner?.options.map((o) => o.value)).toEqual(['Cid', 'Dan'])
    expect(selectSpy.mock.calls.length).toBe(initialCalls + 2)

    const backToEmea = await filterOptions(cache, revisionSource, clock, dashboard, { region: 'EMEA' })
    expect(backToEmea.owner?.options.map((o) => o.value)).toEqual(['Ada', 'Bea'])
    expect(selectSpy.mock.calls.length).toBe(initialCalls + 2)

    now = new Date('2026-03-16T12:00:00Z')
    const nextDay = await filterOptions(cache, revisionSource, clock, dashboard, { region: 'EMEA' })
    expect(nextDay.dated_owner?.options.map((o) => o.value)).toEqual(['Ada', 'Bea'])
    expect(selectSpy.mock.calls.length).toBe(initialCalls + 3)
  })
})
