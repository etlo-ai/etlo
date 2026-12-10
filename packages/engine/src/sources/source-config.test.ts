import { describe, expect, test } from 'bun:test'
import { TLS_FIELDS, TUNNEL_FIELDS, type Connector } from '@etlo/connector-sdk'
import { sourceConfig, type SavedSettings } from './source-config.ts'

const fields: Connector['configFields'] = [
  { key: 'host', label: 'Host', type: 'string', required: true },
  { key: 'port', label: 'Port', type: 'number' },
  { key: 'token', label: 'API token', type: 'secret', required: true },
  { key: 'file', label: 'Export file', type: 'path' },
  { key: 'regions', label: 'Regions', type: 'list' },
]

const tested: SavedSettings = {
  config: { host: 'test.example', port: '8080', file: '/tmp/test.csv', regions: ['eu'] },
  secrets: { token: true },
}

const nothingTested: SavedSettings = { config: {}, secrets: {} }

describe('sourceConfig', () => {
  const cases: {
    name: string
    input: Record<string, unknown>
    test: SavedSettings
    expected: { config: Record<string, unknown>; secrets: Record<string, string>; fromSaved: string[] }
  }[] = [
    {
      name: 'the input wins over the test settings, and secrets are split out',
      input: { host: 'prod.example', port: 5432, token: 'prod-token', file: '/data/export.csv' },
      test: tested,
      expected: {
        config: { host: 'prod.example', port: 5432, file: '/data/export.csv', regions: ['eu'] },
        secrets: { token: 'prod-token' },
        fromSaved: [],
      },
    },
    {
      name: 'missing values fall back to the test settings, except paths; a saved secret is only named',
      input: {},
      test: tested,
      expected: {
        config: { host: 'test.example', port: 8080, regions: ['eu'] },
        secrets: {},
        fromSaved: ['token'],
      },
    },
    {
      name: 'a null value in the input falls back to the test settings like a missing one',
      input: { port: null, host: 'h', token: 't' },
      test: tested,
      expected: {
        config: { host: 'h', port: 8080, regions: ['eu'] },
        secrets: { token: 't' },
        fromSaved: [],
      },
    },
    {
      name: 'number fields are coerced from strings',
      input: { host: 'h', port: '42', token: 't' },
      test: nothingTested,
      expected: { config: { host: 'h', port: 42 }, secrets: { token: 't' }, fromSaved: [] },
    },
    {
      name: 'empty, null and undefined values are left out',
      input: { host: 'h', port: '', token: 't', file: null, regions: undefined },
      test: nothingTested,
      expected: { config: { host: 'h' }, secrets: { token: 't' }, fromSaved: [] },
    },
    {
      name: 'a secret given in the input wins over the saved one',
      input: { host: 'h', token: 't' },
      test: tested,
      expected: {
        config: { host: 'h', port: 8080, regions: ['eu'] },
        secrets: { token: 't' },
        fromSaved: [],
      },
    },
  ]

  for (const { name, input, test: settings, expected } of cases) {
    test(name, () => {
      expect(sourceConfig(fields, input, settings)).toEqual(expected)
    })
  }

  const failures: { name: string; input: Record<string, unknown>; test: SavedSettings; error: string }[] = [
    {
      name: 'a required field with nothing in the input or the test settings is named',
      input: { token: 't' },
      test: nothingTested,
      error: 'Host is required',
    },
    {
      name: 'a required field that is empty in the input is named',
      input: { host: '', token: 't' },
      test: nothingTested,
      error: 'Host is required',
    },
    {
      name: 'an explicit blank in the input never borrows the test value, so a required field fails',
      input: { host: '', token: 't' },
      test: tested,
      error: 'Host is required',
    },
    {
      name: 'a required secret with nothing in either place is named',
      input: { host: 'h' },
      test: nothingTested,
      error: 'API token is required',
    },
    {
      name: 'an explicit blank secret never falls back to the saved one, so a required one fails',
      input: { host: 'h', token: '' },
      test: tested,
      error: 'API token is required',
    },
  ]

  for (const { name, input, test: settings, error } of failures) {
    test(name, () => {
      expect(() => sourceConfig(fields, input, settings)).toThrow(error)
    })
  }

  test('a boolean field is read from the text a form or file holds, and holds its default when nothing sets it', () => {
    const booleans: Connector['configFields'] = [
      { key: 'archived', label: 'Include archived', type: 'boolean' },
      { key: 'open_only', label: 'Open only', type: 'boolean', default: true },
    ]
    expect(sourceConfig(booleans, {}, nothingTested).config).toEqual({ archived: false, open_only: true })
    expect(sourceConfig(booleans, { archived: 'true', open_only: 'false' }, nothingTested).config).toEqual({
      archived: true,
      open_only: false,
    })
    expect(sourceConfig(booleans, { archived: 'yes', open_only: false }, nothingTested).config).toEqual({
      archived: false,
      open_only: false,
    })
  })

  test("a draft's missing required values are left out, as a form loading options sends them", () => {
    const draft = sourceConfig(fields, { token: 't' }, nothingTested, { draft: true })
    expect(draft).toEqual({ config: {}, secrets: { token: 't' }, fromSaved: [] })
  })

  test('a list with options that nothing sets holds All, as the agent adds a source without picking', () => {
    const picker = {
      key: 'repositories',
      label: 'Repositories',
      type: 'list' as const,
      required: true,
      options: true as const,
    }
    const resolved = sourceConfig([...fields, picker], { host: 'h', token: 't' }, nothingTested)
    expect(resolved.config).toEqual({ host: 'h', repositories: { all: true } })
  })

  describe('a choice, and fields shown only for one of its choices', () => {
    const reach: Connector['configFields'] = [
      {
        key: 'via',
        label: 'Connect',
        type: 'choice',
        choices: [
          { value: 'direct', label: 'Directly' },
          { value: 'tunnel', label: 'Through an SSH tunnel' },
        ],
      },
      {
        key: 'bastion',
        label: 'Bastion',
        type: 'string',
        required: true,
        shownFor: { key: 'via', value: 'tunnel' },
      },
      {
        key: 'bastionPassword',
        label: 'Bastion password',
        type: 'secret',
        shownFor: { key: 'via', value: 'tunnel' },
      },
    ]

    test('a choice holds its first choice until another is picked', () => {
      expect(sourceConfig(reach, {}, nothingTested).config).toEqual({ via: 'direct' })
    })

    test('a field shown for another choice is left out, secret or not, and not required', () => {
      const direct = sourceConfig(
        reach,
        { via: 'direct', bastion: 'b', bastionPassword: 'pw' },
        nothingTested,
      )
      expect(direct).toEqual({ config: { via: 'direct' }, secrets: {}, fromSaved: [] })
      const saved = sourceConfig(reach, { via: 'direct' }, { config: {}, secrets: { bastionPassword: true } })
      expect(saved.fromSaved).toEqual([])
    })

    test('a field shown for the choice picked is kept, and required when it says so', () => {
      expect(() => sourceConfig(reach, { via: 'tunnel' }, nothingTested)).toThrow('Bastion is required')
      expect(
        sourceConfig(reach, { via: 'tunnel', bastion: 'b', bastionPassword: 'pw' }, nothingTested),
      ).toEqual({
        config: { via: 'tunnel', bastion: 'b' },
        secrets: { bastionPassword: 'pw' },
        fromSaved: [],
      })
    })

    test('a value that is none of the choices is refused, listing them', () => {
      expect(() => sourceConfig(reach, { via: 'sideways' }, nothingTested)).toThrow(
        'Connect has no choice "sideways": pick direct or tunnel',
      )
    })

    test('a choice only for a local address is kept for one, and refused for any other host', () => {
      const tls: Connector['configFields'] = [
        { key: 'host', label: 'Host', type: 'string' },
        {
          key: 'tls',
          label: 'TLS',
          type: 'choice',
          choices: [
            { value: 'verified', label: 'Verified' },
            { value: 'off', label: 'Off', localOnly: { hostKey: 'host', defaultForLocalHost: true } },
          ],
        },
      ]
      expect(sourceConfig(tls, { host: 'localhost', tls: 'off' }, nothingTested).config).toEqual({
        host: 'localhost',
        tls: 'off',
      })
      expect(() => sourceConfig(tls, { host: 'db.example.com', tls: 'off' }, nothingTested)).toThrow(
        'TLS "Off" is only for a database on this computer, and db.example.com is not: pick Verified',
      )
      const savedOff = { config: { host: 'localhost', tls: 'off' }, secrets: {} }
      expect(() => sourceConfig(tls, { host: 'db.example.com' }, savedOff)).toThrow('TLS "Off" is only for')
    })

    test('a field shown for a choice that is itself hidden is hidden too', () => {
      const direct = sourceConfig(
        TUNNEL_FIELDS,
        { connect: 'direct', sshSignIn: 'password', sshKeyFile: '/k', sshPassword: 'pw' },
        nothingTested,
      )
      expect(direct).toEqual({ config: { connect: 'direct' }, secrets: {}, fromSaved: [] })
      const tunnelled = { connect: 'ssh-tunnel', sshHost: 'bastion', sshUser: 'etlo', sshSignIn: 'password' }
      expect(() => sourceConfig(TUNNEL_FIELDS, tunnelled, nothingTested)).toThrow(
        'Bastion password is required',
      )
    })

    test('TLS off is kept for any host reached through an SSH tunnel', () => {
      const fields = [
        { key: 'host', label: 'Host', type: 'string' as const },
        ...TLS_FIELDS,
        ...TUNNEL_FIELDS,
      ]
      const tunnelled = {
        host: 'db.internal',
        tls: 'off',
        connect: 'ssh-tunnel',
        sshHost: 'bastion.example.com',
        sshUser: 'etlo',
        sshSignIn: 'agent',
      }
      expect(sourceConfig(fields, tunnelled, nothingTested).config.tls).toBe('off')
      expect(() => sourceConfig(fields, { ...tunnelled, connect: 'direct' }, nothingTested)).toThrow(
        'TLS "Off" is only for a database on this computer or through an SSH tunnel',
      )
    })
  })

  describe('a tables setting', () => {
    const tables = [{ key: 'tables', label: 'Tables', type: 'tables' as const, required: true }]

    test('needs at least one table, and never borrows the tables a connector test named', () => {
      const testNamed = { config: { tables: ['public.orders'] }, secrets: {} }
      for (const input of [{}, { tables: [] }, { tables: [' '] }]) {
        expect(() => sourceConfig(tables, input, testNamed)).toThrow('Pick at least one table')
      }
    })

    test('holds each table named once, and refuses anything but a list of names', () => {
      const named = sourceConfig(tables, { tables: [' public.a ', 'sales.b', 'public.a'] }, nothingTested)
      expect(named.config).toEqual({ tables: ['public.a', 'sales.b'] })
      expect(() => sourceConfig(tables, { tables: 'public.a' }, nothingTested)).toThrow(
        'Tables holds a list of tables',
      )
      expect(() => sourceConfig(tables, { tables: [7] }, nothingTested)).toThrow(
        'Tables holds a list of tables',
      )
    })
  })

  describe('a cursors setting', () => {
    const cursors = [{ key: 'cursors', label: 'Cursor columns', type: 'cursors' as const }]

    test("holds a cursor column per table, leaves out a table whose cursor is cleared, and never borrows a connector test's", () => {
      const testNamed = { config: { cursors: { 'public.orders': 'updated_at' } }, secrets: {} }
      const named = sourceConfig(
        cursors,
        { cursors: { 'public.orders': ' updated_at ', 'public.events': '', 'sales.b': null } },
        testNamed,
      )
      expect(named.config).toEqual({ cursors: { 'public.orders': 'updated_at' } })
      expect(sourceConfig(cursors, {}, testNamed).config).toEqual({})
      expect(sourceConfig(cursors, { cursors: { 'public.orders': '' } }, nothingTested).config).toEqual({})
    })

    test('refuses anything but tables each with the name of a column', () => {
      for (const value of ['updated_at', ['updated_at'], { 'public.orders': 7 }]) {
        expect(() => sourceConfig(cursors, { cursors: value }, nothingTested)).toThrow(
          'Cursor columns holds a column name for each table read by a cursor',
        )
      }
    })
  })

  describe('a snapshot-days setting', () => {
    const snapshotDays = [
      { key: 'snapshotDays', label: 'Read in full every', type: 'snapshot-days' as const },
    ]

    test("holds days or off per table, leaves out a table whose setting is cleared, and never borrows a connector test's", () => {
      const testNamed = { config: { snapshotDays: { 'public.orders': 30 } }, secrets: {} }
      const named = sourceConfig(
        snapshotDays,
        { snapshotDays: { ' public.orders ': 30, 'public.events': 'off', 'sales.b': null } },
        testNamed,
      )
      expect(named.config).toEqual({ snapshotDays: { 'public.orders': 30, 'public.events': 'off' } })
      expect(sourceConfig(snapshotDays, {}, testNamed).config).toEqual({})
    })

    test('refuses anything but tables each with a whole number of days or off', () => {
      for (const value of [
        7,
        ['public.orders'],
        { 'public.orders': 0 },
        { 'public.orders': 1.5 },
        { a: 'never' },
      ]) {
        expect(() => sourceConfig(snapshotDays, { snapshotDays: value }, nothingTested)).toThrow(
          'Read in full every holds, for each table read by a cursor, how many days apart it is read in full',
        )
      }
    })
  })

  describe('a structured_list setting', () => {
    const reportsField: Connector['configFields'][number] = {
      key: 'custom_reports',
      label: 'Custom reports',
      type: 'structured_list',
      itemLabel: 'Custom report',
      fields: [
        { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
        { key: 'level', label: 'Level', type: 'string', required: true, options: true },
        { key: 'metrics', label: 'Metrics', type: 'list', required: true, options: true },
        { key: 'lookback_days', label: 'Lookback days', type: 'number' },
        { key: 'include_deleted', label: 'Include deleted', type: 'boolean', default: false },
      ],
    }

    test('validates and normalizes entries, applies boolean defaults, and omits optional empty lists', () => {
      const resolved = sourceConfig(
        [reportsField],
        {
          custom_reports: [
            {
              name: ' campaign_perf ',
              level: 'campaign',
              metrics: [' impressions ', 'clicks', 'impressions'],
              lookback_days: '30',
            },
          ],
        },
        nothingTested,
      )
      expect(resolved.config).toEqual({
        custom_reports: [
          {
            name: 'campaign_perf',
            level: 'campaign',
            metrics: ['impressions', 'clicks'],
            lookback_days: 30,
            include_deleted: false,
          },
        ],
      })
      expect(sourceConfig([reportsField], {}, nothingTested).config).toEqual({})
      expect(sourceConfig([reportsField], { custom_reports: [] }, nothingTested).config).toEqual({})
    })

    test('requires at least one entry when required is set', () => {
      const requiredField = { ...reportsField, required: true }
      expect(() => sourceConfig([requiredField], {}, nothingTested)).toThrow(
        'Add at least one Custom report in Custom reports',
      )
      expect(() => sourceConfig([requiredField], { custom_reports: [] }, nothingTested)).toThrow(
        'Add at least one Custom report in Custom reports',
      )
    })

    test('refuses non-arrays, non-object entries, unknown sub-fields, wrong types, and missing required sub-fields', () => {
      expect(() => sourceConfig([reportsField], { custom_reports: 'bad' }, nothingTested)).toThrow(
        'Custom reports must be a list of Custom report entries',
      )

      expect(() =>
        sourceConfig([reportsField], { custom_reports: ['not-an-object'] }, nothingTested),
      ).toThrow('Custom reports (Custom report #1) must be an object')

      expect(() =>
        sourceConfig(
          [reportsField],
          { custom_reports: [{ name: 'a', level: 'campaign', metrics: ['clicks'], extra: 1 }] },
          nothingTested,
        ),
      ).toThrow('Custom reports (Custom report #1): unknown field "extra"')

      expect(() =>
        sourceConfig(
          [reportsField],
          { custom_reports: [{ name: 123, level: 'campaign', metrics: ['clicks'] }] },
          nothingTested,
        ),
      ).toThrow('Custom reports (Custom report #1): Report name must be text')

      expect(() =>
        sourceConfig(
          [reportsField],
          { custom_reports: [{ name: 'a', level: 'campaign', metrics: ['clicks'], lookback_days: 'abc' }] },
          nothingTested,
        ),
      ).toThrow('Custom reports (Custom report #1): Lookback days must be a number')

      expect(() =>
        sourceConfig(
          [reportsField],
          { custom_reports: [{ name: 'a', level: 'campaign', metrics: ['clicks'], lookback_days: true }] },
          nothingTested,
        ),
      ).toThrow('Custom reports (Custom report #1): Lookback days must be a number')

      expect(() =>
        sourceConfig(
          [reportsField],
          { custom_reports: [{ name: 'a', level: 'campaign', metrics: ['clicks'], include_deleted: 'yes' }] },
          nothingTested,
        ),
      ).toThrow('Custom reports (Custom report #1): Include deleted must be true or false')

      expect(() =>
        sourceConfig(
          [reportsField],
          { custom_reports: [{ name: 'a', level: 'campaign', metrics: 'clicks' }] },
          nothingTested,
        ),
      ).toThrow('Custom reports (Custom report #1): Metrics must be a list of strings')

      expect(() =>
        sourceConfig(
          [reportsField],
          { custom_reports: [{ name: 'a', level: 'campaign', metrics: [] }] },
          nothingTested,
        ),
      ).toThrow('Custom reports (Custom report #1): Metrics is required')
    })

    test('enforces unique constraints across entries (case-insensitive for strings)', () => {
      expect(() =>
        sourceConfig(
          [reportsField],
          {
            custom_reports: [
              { name: 'Daily_Spend', level: 'campaign', metrics: ['clicks'] },
              { name: 'daily_spend', level: 'adset', metrics: ['impressions'] },
            ],
          },
          nothingTested,
        ),
      ).toThrow('Custom reports: duplicate Report name "daily_spend" (Custom report #1 and #2)')
    })

    test('in draft mode, incomplete structured_list entries do not block option or host reads', () => {
      const requiredField = { ...reportsField, required: true }
      expect(
        sourceConfig([requiredField], { custom_reports: [{ name: '' }] }, nothingTested, { draft: true })
          .config,
      ).toEqual({})
    })
  })
})
