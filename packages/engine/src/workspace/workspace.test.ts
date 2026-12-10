import { afterEach, describe, expect, test } from 'bun:test'
import { UTC, parseTimezone } from '@etlo/calendar'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WAREHOUSE_CATALOG } from '../db/duckdb.ts'
import { validateId, Workspace } from './workspace.ts'

const roots: string[] = []
const lockedFolders: string[] = []
afterEach(async () => {
  await Promise.all(lockedFolders.splice(0).map((folder) => chmod(folder, 0o755)))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function emptyWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'etlo-workspace-'))
  roots.push(root)
  await mkdir(join(root, 'dashboards'))
  await mkdir(join(root, 'models'))
  return new Workspace(root)
}

describe('one dashboard', () => {
  test('is read by id, with its blocks normalized as the list read is; an unknown id reads as undefined', async () => {
    const workspace = await emptyWorkspace()
    const saved = await workspace.saveDashboard({
      id: 'sales',
      title: 'Sales',
      blocks: [{ id: 'total', title: 'Total', type: 'kpi', sql: 'select 1 as value' }],
    })

    expect(await workspace.dashboard('sales')).toEqual(saved)
    expect(await workspace.dashboard('nope')).toBeUndefined()
  })
})

function writeDashboardFile(workspace: Workspace, name: string, text: string) {
  return writeFile(join(workspace.root, 'dashboards', `${name}.json`), text)
}

describe('an unreadable dashboard', () => {
  test('is unreadable when it holds a value the types do not: its read names the file and the field, and the other dashboards still read', async () => {
    const workspace = await emptyWorkspace()
    const sales = await workspace.saveDashboard({
      id: 'sales',
      title: 'Sales',
      blocks: [{ id: 'total', title: 'Total', type: 'kpi', sql: 'select 1 as value' }],
    })
    const margin = { id: 'margin', title: 'Margin', type: 'kpi', sql: 'select 1 as value', format: 'decimal' }
    await writeDashboardFile(
      workspace,
      'margins',
      JSON.stringify({ id: 'margins', title: 'Margins', blocks: [margin] }),
    )

    const problem =
      'dashboards/margins.json is not a dashboard this version of Etlo reads: blocks[0].format: Invalid option: expected one of "number"|"currency"|"percent". Fix the file, or undo the change that broke it in History.'
    expect(await workspace.dashboards()).toEqual([sales])
    expect(await workspace.dashboardFiles()).toEqual({
      dashboards: [sales],
      unreadable: [{ id: 'margins', problem }],
    })
    await expect(workspace.dashboard('margins')).rejects.toThrow(problem)
    expect(await workspace.dashboard('sales')).toEqual(sales)
  })

  test('names the field for a widget type and a filter type this version does not have, too', async () => {
    const workspace = await emptyWorkspace()
    const gauge = { id: 'speed', title: 'Speed', type: 'gauge', sql: 'select 1 as value' }
    await writeDashboardFile(
      workspace,
      'gauges',
      JSON.stringify({ id: 'gauges', title: 'Gauges', blocks: [gauge] }),
    )
    const toggle = { id: 'open', label: 'Open only', type: 'toggle' }
    await writeDashboardFile(
      workspace,
      'toggles',
      JSON.stringify({ id: 'toggles', title: 'Toggles', filters: [toggle], blocks: [] }),
    )

    const { unreadable } = await workspace.dashboardFiles()
    expect(unreadable).toEqual([
      { id: 'gauges', problem: expect.stringContaining('dashboards/gauges.json') },
      { id: 'toggles', problem: expect.stringContaining('dashboards/toggles.json') },
    ])
    expect(unreadable[0]!.problem).toContain('blocks[0].type: ')
    expect(unreadable[1]!.problem).toContain('filters[0].type: ')
  })

  test("reads a select filter's options with labels, and a filter's default of null", async () => {
    const workspace = await emptyWorkspace()
    const filters = [
      { id: 'team', label: 'Team', type: 'select', options: ['b', { value: 'a', label: 'Team A' }] },
      { id: 'name', label: 'Name', type: 'text', default: null },
    ]
    await writeDashboardFile(
      workspace,
      'teams',
      JSON.stringify({ id: 'teams', title: 'Teams', filters, blocks: [] }),
    )

    const files: unknown = await workspace.dashboardFiles()
    expect(files).toEqual({
      dashboards: [{ id: 'teams', title: 'Teams', filters, blocks: [] }],
      unreadable: [],
    })
  })

  test('answers its problem for its name even when another file holds a dashboard of that id', async () => {
    const workspace = await emptyWorkspace()
    await writeDashboardFile(
      workspace,
      'archive',
      JSON.stringify({ id: 'sales', title: 'Sales', blocks: [] }),
    )
    await writeDashboardFile(workspace, 'sales', '{ "id": "other"')

    await expect(workspace.dashboard('sales')).rejects.toThrow('dashboards/sales.json is not a dashboard')
  })

  test('treats a dashboard file whose name differs from its id as unreadable so two files cannot share or overwrite an id', async () => {
    const workspace = await emptyWorkspace()
    const sales = { id: 'sales', title: 'Sales', blocks: [] }
    await writeDashboardFile(workspace, 'sales', JSON.stringify(sales))
    await writeDashboardFile(
      workspace,
      'archive',
      JSON.stringify({ id: 'sales', title: 'Old sales', blocks: [] }),
    )

    const files = await workspace.dashboardFiles()
    expect(files.dashboards).toEqual([sales])
    expect(files.unreadable).toEqual([
      {
        id: 'archive',
        problem: expect.stringContaining('its id is "sales", not "archive"'),
      },
    ])
    await expect(workspace.dashboard('archive')).rejects.toThrow('rename the file to sales.json')
    expect(await workspace.dashboard('sales')).toEqual(sales)
  })

  test('is unreadable when its JSON is broken, under its file name and without quoting what it holds', async () => {
    const workspace = await emptyWorkspace()
    await writeDashboardFile(workspace, 'cut_off', '{ "id": "cut_off", "title": "hunter2')

    const problem =
      'dashboards/cut_off.json is not a dashboard this version of Etlo reads: it is not valid JSON. Fix the file, or undo the change that broke it in History.'
    expect(await workspace.dashboardFiles()).toEqual({
      dashboards: [],
      unreadable: [{ id: 'cut_off', problem }],
    })
    await expect(workspace.dashboard('cut_off')).rejects.toThrow(problem)
  })

  test('is read with the keys this version does not know kept, and its blocks may be left out', async () => {
    const workspace = await emptyWorkspace()
    const total = { id: 'total', title: 'Total', type: 'kpi', sql: 'select 1 as value', sparkle: 'on' }
    await writeDashboardFile(
      workspace,
      'newer',
      JSON.stringify({ id: 'newer', title: 'Newer', theme: 'dusk', blocks: [total] }),
    )
    await writeDashboardFile(workspace, 'bare', JSON.stringify({ id: 'bare', title: 'Bare' }))

    const files: unknown = await workspace.dashboardFiles()
    expect(files).toEqual({
      dashboards: [
        { id: 'bare', title: 'Bare', blocks: [] },
        {
          id: 'newer',
          title: 'Newer',
          theme: 'dusk',
          blocks: [{ ...total, width: 'quarter', height: 'short' }],
        },
      ],
      unreadable: [],
    })
  })
})

describe("a project folder's listing", () => {
  test('a missing folder lists nothing', async () => {
    const workspace = await emptyWorkspace()

    expect(await workspace.sources()).toEqual([])
    expect(await workspace.connectorSpecs()).toEqual([])
  })

  test.each([
    ['sources', (workspace: Workspace) => workspace.sources()],
    ['models', (workspace: Workspace) => workspace.models()],
    ['dashboards', (workspace: Workspace) => workspace.dashboardFiles()],
    ['connectors', (workspace: Workspace) => workspace.connectorSpecs()],
  ])('an unreadable %s folder throws, saying to give Etlo permission to read it', async (folder, list) => {
    const workspace = await emptyWorkspace()
    const unreadable = join(workspace.root, folder)
    await mkdir(unreadable, { recursive: true })
    await chmod(unreadable, 0o000)
    lockedFolders.push(unreadable)

    await expect(list(workspace)).rejects.toThrow(/EACCES.*Check that it is a folder Etlo may read/)
  })
})

describe('one model', () => {
  test('is read by name, with its SQL as the list read has it; an unknown name reads as undefined', async () => {
    const workspace = await emptyWorkspace()
    await workspace.saveModel({ name: 'orders', sql: 'select 1 as x' })

    expect(await workspace.model('orders')).toEqual({ name: 'orders', sql: 'select 1 as x\n' })
    expect(await workspace.model('nope')).toBeUndefined()
  })

  test('reads, validates, normalizes, saves, and deletes optional check sidecars while ignoring orphaned json', async () => {
    const workspace = await emptyWorkspace()
    await workspace.saveModel(
      { name: 'orders', sql: 'select 1 as id, 10 as amount' },
      {
        checks: [
          { id: 'pk_id', kind: 'unique', columns: ['id'] },
          { id: 'non_null_amount', kind: 'not_null', columns: ['amount'] },
          { id: 'valid_status', kind: 'accepted_values', column: 'status', values: ['open', 'closed'] },
          { id: 'positive_amount', kind: 'sql', sql: 'select * from {{this}} where amount < 0' },
        ],
      },
    )
    await workspace.saveModel({ name: 'plain', sql: 'select 2 as id' })
    await writeFile(join(workspace.root, 'models', 'orphan.json'), JSON.stringify({ checks: [] }))

    const files = await workspace.modelFiles()
    expect(files).toEqual([
      {
        name: 'orders',
        sql: 'select 1 as id, 10 as amount\n',
        sidecar: {
          kind: 'valid',
          checks: [
            { id: 'pk_id', kind: 'unique', columns: ['id'], onFail: 'block' },
            { id: 'non_null_amount', kind: 'not_null', columns: ['amount'], onFail: 'block' },
            {
              id: 'valid_status',
              kind: 'accepted_values',
              column: 'status',
              values: ['open', 'closed'],
              onFail: 'warn',
            },
            {
              id: 'positive_amount',
              kind: 'sql',
              sql: 'select * from {{this}} where amount < 0',
              onFail: 'warn',
            },
          ],
        },
      },
      { name: 'plain', sql: 'select 2 as id\n', sidecar: { kind: 'none' } },
    ])

    await workspace.deleteModel('orders')
    expect(await workspace.modelFile('orders')).toBeUndefined()
    expect(await workspace.modelFiles()).toEqual([
      { name: 'plain', sql: 'select 2 as id\n', sidecar: { kind: 'none' } },
    ])
  })

  test('marks an unreadable sidecar on one model without breaking other models', async () => {
    const workspace = await emptyWorkspace()
    await workspace.saveModel({ name: 'good', sql: 'select 1 as id' })
    await workspace.saveModel({ name: 'bad_json', sql: 'select 1 as id' })
    await workspace.saveModel({ name: 'bad_shape', sql: 'select 1 as id' })
    await workspace.saveModel({ name: 'dup_ids', sql: 'select 1 as id' })
    await workspace.saveModel({ name: 'no_this', sql: 'select 1 as id' })

    await writeFile(join(workspace.root, 'models', 'bad_json.json'), '{ not json')
    await writeFile(
      join(workspace.root, 'models', 'bad_shape.json'),
      JSON.stringify({ checks: [{ id: 'x', kind: 'unique', columns: [] }] }),
    )
    await writeFile(
      join(workspace.root, 'models', 'dup_ids.json'),
      JSON.stringify({
        checks: [
          { id: 'same', kind: 'unique', columns: ['id'] },
          { id: 'same', kind: 'not_null', columns: ['id'] },
        ],
      }),
    )
    await writeFile(
      join(workspace.root, 'models', 'no_this.json'),
      JSON.stringify({ checks: [{ id: 'q', kind: 'sql', sql: 'select 1' }] }),
    )

    const files = await workspace.modelFiles()
    const byName = new Map(files.map((file) => [file.name, file.sidecar]))
    expect(byName.get('good')).toEqual({ kind: 'none' })
    expect(byName.get('bad_json')).toEqual({
      kind: 'unreadable',
      problem: expect.stringContaining('models/bad_json.json'),
    })
    expect(byName.get('bad_shape')).toEqual({
      kind: 'unreadable',
      problem: expect.stringContaining('checks[0].columns'),
    })
    expect(byName.get('dup_ids')).toEqual({
      kind: 'unreadable',
      problem: expect.stringContaining('Duplicate check id "same"'),
    })
    expect(byName.get('no_this')).toEqual({
      kind: 'unreadable',
      problem: expect.stringContaining('{{this}}'),
    })
  })
})

describe('validateId', () => {
  test('accepts lowercase identifiers', () => {
    for (const id of ['a', 'github', 'my_source_2', 'x'.repeat(63)]) {
      expect(() => validateId(id)).not.toThrow()
    }
  })

  test('rejects anything that is not a lowercase identifier', () => {
    for (const id of ['', 'Github', '1st', 'my-source', 'a b', 'x'.repeat(64)]) {
      expect(() => validateId(id)).toThrow(`Invalid id "${id}"`)
    }
  })

  test('rejects model ids prefixed with __stage_', () => {
    expect(() => validateId('__stage_deals')).toThrow('__stage_')
    expect(() => validateId('__stage_')).toThrow('__stage_')
  })

  test("rejects the engine's own schemas and DuckDB's catalogs", () => {
    for (const id of [
      'models',
      'main',
      'temp',
      'information_schema',
      'pg_catalog',
      WAREHOUSE_CATALOG,
      'memory',
      'system',
    ]) {
      expect(() => validateId(id)).toThrow(`Invalid id "${id}"`)
    }
  })
})

describe('the project timezone', () => {
  const written = async (text: string | null) => {
    const workspace = await emptyWorkspace()
    if (text !== null) await writeFile(join(workspace.root, 'project.json'), text)
    return workspace.projectTimezone()
  }

  test('is the timezone the project file names', async () => {
    const berlin = parseTimezone('Europe/Berlin')!
    expect(await written('{ "timezone": "Europe/Berlin" }')).toEqual({ kind: 'named', timezone: berlin })
    expect(await written('{ "timezone": "UTC" }')).toEqual({ kind: 'named', timezone: UTC })
  })

  test('is missing when there is no project file, so the engine gives it the machine timezone', async () => {
    expect(await written(null)).toEqual({ kind: 'missing', timezone: UTC })
  })

  test('is UTC when the project file names none, so a file an undo restored is not given the machine timezone again', async () => {
    expect(await written('{}')).toEqual({ kind: 'named', timezone: UTC })
  })

  test('is UTC with a problem that quotes what was read, when the file names something that is not a timezone', async () => {
    const cases: [string, string][] = [
      [
        '{ "timezone": "Europe/Berln" }',
        'project.json names the timezone "Europe/Berln", which is not a timezone',
      ],
      ['{ "timezone": "+02:00" }', 'project.json names the timezone "+02:00", which is not a timezone'],
      ['{ "timezone": 2 }', 'project.json names the timezone 2, which is not a timezone'],
      [
        '{ "timezone": "UTC\'; drop table x; --" }',
        `project.json names the timezone "UTC'; drop table x; --"`,
      ],
      ['["UTC"]', 'project.json is ["UTC"], not an object with a "timezone"'],
      ['{ "timezone": ', 'project.json is not JSON'],
    ]
    for (const [text, problem] of cases) {
      const read = await written(text)
      expect(read).toMatchObject({ kind: 'problem', timezone: UTC })
      expect(read.kind === 'problem' && read.problem).toStartWith(problem)
      expect(read.kind === 'problem' && read.problem).toContain('so days start at midnight UTC')
    }
  })
})

describe('the project context', () => {
  test('is missing when context.md does not exist, and round-trips plain Markdown when saved', async () => {
    const workspace = await emptyWorkspace()
    expect(await workspace.projectContext()).toEqual({ kind: 'missing', markdown: '', bytes: 0 })

    const markdown = '# Business rules\n\n- Fiscal year starts February 1.\n'
    const saved = await workspace.saveProjectContext(markdown)
    expect(saved).toEqual({
      kind: 'present',
      markdown,
      bytes: Buffer.byteLength(markdown, 'utf8'),
    })
    expect(await workspace.projectContext()).toEqual(saved)
    expect(await readFile(join(workspace.root, 'context.md'), 'utf8')).toBe(markdown)
  })

  test('enforces the 8 KB UTF-8 byte cap on save and fails closed when a hand-edited file exceeds it', async () => {
    const workspace = await emptyWorkspace()
    const exactAscii = 'a'.repeat(8192)
    expect(await workspace.saveProjectContext(exactAscii)).toEqual({
      kind: 'present',
      markdown: exactAscii,
      bytes: 8192,
    })

    const overByOneByte = 'a'.repeat(8193)
    await expect(workspace.saveProjectContext(overByOneByte)).rejects.toThrow(/8,192|8 KB/)
    expect(await workspace.projectContext()).toEqual({
      kind: 'present',
      markdown: exactAscii,
      bytes: 8192,
    })

    const multiByteOver = '€'.repeat(2731)
    expect(Buffer.byteLength(multiByteOver, 'utf8')).toBe(8193)
    await expect(workspace.saveProjectContext(multiByteOver)).rejects.toThrow(/8,192|8 KB/)

    await writeFile(join(workspace.root, 'context.md'), overByOneByte)
    const oversized = await workspace.projectContext()
    expect(oversized.kind).toBe('problem')
    expect(oversized.markdown).toBe('')
    expect(oversized.bytes).toBe(8193)
    if (oversized.kind === 'problem') expect(oversized.problem).toMatch(/8,192|8 KB/)
  })

  test('clearing with empty or whitespace-only text removes context.md', async () => {
    const workspace = await emptyWorkspace()
    await workspace.saveProjectContext('Exclude test accounts.')
    expect(await workspace.saveProjectContext('   \n')).toEqual({ kind: 'missing', markdown: '', bytes: 0 })
    expect(await workspace.projectContext()).toEqual({ kind: 'missing', markdown: '', bytes: 0 })
  })

  test('refuses to read or write through a symlinked context.md', async () => {
    const workspace = await emptyWorkspace()
    const outside = await mkdtemp(join(tmpdir(), 'etlo-outside-'))
    roots.push(outside)
    const secretFile = join(outside, 'secret.txt')
    await writeFile(secretFile, 'do not read')
    await symlink(secretFile, join(workspace.root, 'context.md'))

    const read = await workspace.projectContext()
    expect(read.kind).toBe('problem')
    expect(read.markdown).toBe('')
    if (read.kind === 'problem') expect(read.problem).toContain('link')

    await expect(workspace.saveProjectContext('overwrite')).rejects.toThrow('link')
    expect(await readFile(secretFile, 'utf8')).toBe('do not read')
  })

  test('returns a problem instead of throwing when context.md is unreadable (EACCES)', async () => {
    if (process.getuid?.() === 0) return
    const workspace = await emptyWorkspace()
    const path = join(workspace.root, 'context.md')
    await writeFile(path, 'Secret rules')
    await chmod(path, 0o000)
    try {
      const read = await workspace.projectContext()
      expect(read.kind).toBe('problem')
      expect(read.markdown).toBe('')
      if (read.kind === 'problem') expect(read.problem).toMatch(/Couldn't read context\.md/i)
    } finally {
      await chmod(path, 0o644)
    }
  })
})
