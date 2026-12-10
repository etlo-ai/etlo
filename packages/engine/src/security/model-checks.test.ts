import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { converse, scriptedModel, step, toolOutput, user } from '../agent/agent-fixtures.ts'
import { projectTools } from '../agent/project-tools.ts'
import { NotAMember, PermissionDenied } from '../auth/principal.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import {
  anyoneAs,
  cleanup,
  closeTestEngine,
  historyOf,
  member,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

const SECRET = 'SUPERSECRETKEY123'

function caller(port: number, token = 't') {
  return (method: string, path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...headers },
    })
}

async function keyedEngine(secret = SECRET) {
  const secrets = memorySecrets()
  const engine = await openTestEngine({ allowPrivateNetwork: true, secrets, inMemory: false })
  const { spec } = keyApi(secret)
  await engine.saveConnector(owner, spec())
  await engine.createSource(owner, {
    id: 'keyed',
    name: 'Keyed',
    connector: 'keyed',
    config: { key: secret },
  })
  return { engine, secrets }
}

describe('model check SQL read-only and lockdown enforcement', () => {
  test('refuses write, DDL, multi-statement, and file/network reads inside sql checks', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'victim', 'select 1 as id')
    const probes = [
      'drop table models.victim; select * from {{this}}',
      'select * from {{this}}; drop table models.victim',
      'delete from models.victim where id in (select id from {{this}})',
      'insert into models.victim select id from {{this}}',
      'create table models.pwned as select * from {{this}}',
      "select * from {{this}}, read_csv('/etc/passwd')",
      "select * from {{this}}, read_text('/etc/hosts')",
      "select * from {{this}}, glob('/etc/*')",
      "select * from {{this}}, read_csv('https://example.com/data.csv')",
    ]

    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(join(dir, 'guarded.sql'), 'select 1 as id\n')
    await writeFile(
      join(dir, 'guarded.json'),
      JSON.stringify({
        checks: probes.map((sql, index) => ({
          id: `probe_${index}`,
          kind: 'sql',
          sql,
          onFail: 'block',
        })),
      }),
    )

    const statuses = await engine['modelRuntime'].buildModels()
    const guarded = statuses.find((s) => s.name === 'guarded')!
    expect(guarded.checkStatus).toBe('blocked')
    expect(guarded.rebuilt).toBe(false)

    const detail = await engine.modelChecks(owner, 'guarded')
    expect(detail.checks).toHaveLength(probes.length)
    for (const outcome of detail.checks) {
      expect(outcome).toMatchObject({
        status: 'error',
        error: expect.stringMatching(/Only SELECT|Expected one statement|disabled by configuration/),
      })
    }

    expect((await engine.query(owner, 'select id from models.victim')).rows).toEqual([{ id: 1 }])
    await expect(engine.query(owner, 'select * from models.pwned')).rejects.toThrow()
    await expect(engine.query(owner, 'select * from models.guarded')).rejects.toThrow()
  })
})

describe('staged model id refusal', () => {
  test('refuses __stage_ model ids in saveModel, workspace, and HTTP check routes', async () => {
    const engine = await openTestEngine()
    await expect(engine.saveModel(owner, '__stage_deals', 'select 1 as id')).rejects.toThrow('__stage_')
    await expect(
      workspaceOf(engine).saveModel({ name: '__stage_deals', sql: 'select 1 as id' }),
    ).rejects.toThrow('__stage_')

    const request = caller(serveTestEngine(engine).port!)
    const response = await request('GET', '/api/models/__stage_deals/checks')
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toStartWith('Unknown model "__stage_deals"')
  })
})

describe('model check HTTP routes and role checks', () => {
  test('require authentication, refuse non-members, allow viewers and members to read, and refuse viewer edits', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'orders', 'select 1 as id', {
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'] }],
    })

    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const asMember = serveTestEngine(engine, 't', anyoneAs(member))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })

    for (const path of ['/api/models/checks', '/api/models/orders/checks']) {
      expect((await fetch(`http://127.0.0.1:${asViewer.port}${path}`)).status).toBe(401)
      expect((await caller(nobody.port!)(`GET`, path)).status).toBe(403)
      expect((await caller(asViewer.port!)(`GET`, path)).status).toBe(200)
      expect((await caller(asMember.port!)(`GET`, path)).status).toBe(200)
    }

    const detail = (await (await caller(asViewer.port!)('GET', '/api/models/orders/checks')).json()) as {
      model: string
      status: string
      heldLive: boolean
      checks: { id: string; status: string }[]
    }
    expect(detail).toMatchObject({
      model: 'orders',
      status: 'passing',
      heldLive: false,
      checks: [{ id: 'unique_id', status: 'passed' }],
    })

    const missing = await caller(asViewer.port!)('GET', '/api/models/nope/checks')
    expect(missing.status).toBe(400)
    expect(((await missing.json()) as { error: string }).error).toStartWith('Unknown model "nope"')

    await expect(
      engine.saveModel(viewer, 'orders', 'select 2 as id', {
        checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'] }],
      }),
    ).rejects.toBeInstanceOf(PermissionDenied)
  })
})

describe('secret redaction and storage isolation for model checks', () => {
  test('masks saved secrets in check error messages and sample offending rows across meta.sqlite and HTTP, and never commits results to git', async () => {
    const { engine, secrets } = await keyedEngine()
    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(
      join(dir, 'leaky.sql'),
      `select * from (values ('${SECRET}', 'bad'), ('${SECRET}', 'bad')) t(token, status)\n`,
    )
    await writeFile(
      join(dir, 'leaky.json'),
      JSON.stringify({
        checks: [
          { id: 'unique_token', kind: 'unique', columns: ['token'], onFail: 'block' },
          {
            id: 'leaky_cell_err',
            kind: 'sql',
            sql: 'select token::integer as n from {{this}}',
            onFail: 'block',
          },
          {
            id: 'leaky_lit_err',
            kind: 'sql',
            sql: `select '${SECRET}'::integer as n from {{this}}`,
            onFail: 'block',
          },
        ],
      }),
    )

    await engine['modelRuntime'].buildModels()
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const single = await (await request('GET', '/api/models/leaky/checks')).text()
    const all = await (await request('GET', '/api/models/checks')).text()
    const overview = await (await request('GET', '/api/overview')).text()
    for (const payload of [single, all, overview]) {
      expect(payload).not.toContain(SECRET)
    }

    const parsed = JSON.parse(single) as {
      status: string
      checks: { id: string; sampleRows: Record<string, unknown>[]; error: string | null }[]
    }
    expect(parsed.status).toBe('blocked')
    expect(parsed.checks[0]!.sampleRows).toEqual([{ token: '***', duplicate_count: 2 }])
    expect(parsed.checks[1]!.error).toContain("Could not convert string '***'")

    const stored = metaOf(engine).modelChecks.of('leaky')
    expect(JSON.stringify(stored)).not.toContain(SECRET)

    const { root } = workspaceOf(engine)
    const entries = await historyOf(engine).timeline(20)
    expect(entries.flatMap((e) => e.files).some((f) => f.path.includes('meta.sqlite'))).toBe(false)
    await closeTestEngine(engine)

    const reopened = await openTestEngine({ root, secrets })
    const afterReopen = await reopened.modelChecks(viewer, 'leaky')
    expect(afterReopen.status).toBe('blocked')
    expect(JSON.stringify(afterReopen)).not.toContain(SECRET)
  })

  test('fails closed and leaks no secret when sources folder is unreadable during redaction', async () => {
    const { engine } = await keyedEngine()
    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(join(dir, 'secret_rows.sql'), `select '${SECRET}' as token, 'x' as status\n`)
    await writeFile(
      join(dir, 'secret_rows.json'),
      JSON.stringify({
        checks: [
          { id: 'bad_val', kind: 'accepted_values', column: 'token', values: ['ok'], onFail: 'block' },
          {
            id: 'status_ok',
            kind: 'accepted_values',
            column: 'status',
            values: ['x', SECRET],
            onFail: 'warn',
          },
        ],
      }),
    )

    const sourcesDir = join(workspaceOf(engine).root, 'sources')
    await chmod(sourcesDir, 0o000)
    onCleanup(() => chmod(sourcesDir, 0o755))

    await engine['modelRuntime'].buildModels()
    const detail = await engine.modelChecks(viewer, 'secret_rows')
    expect(detail.status).toBe('blocked')
    expect(detail.checks[0]).toMatchObject({
      status: 'failed',
      offendingCount: 1,
      sampleRows: [],
      samplesHidden: true,
    })
    expect(detail.definitions[1]).toMatchObject({ id: 'status_ok', values: ['[hidden]', '[hidden]'] })
    expect(JSON.stringify(detail)).not.toContain(SECRET)
  })
})

describe('agent save_model check security probes', () => {
  test('refuses viewer check edits through save_model tool and leaves the sidecar untouched', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'orders', 'select 1 as id', {
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'] }],
    })
    const sidecarPath = join(workspaceOf(engine).root, 'models', 'orders.json')
    const sidecarBefore = await readFile(sidecarPath, 'utf8')

    const tools = projectTools(engine, viewer)
    await expect(
      tools.save_model.execute!(
        { name: 'orders', sql: 'select 1 as id', checks: [] },
        { toolCallId: 'probe-1', messages: [], abortSignal: new AbortController().signal, context: {} },
      ),
    ).rejects.toBeInstanceOf(PermissionDenied)

    await expect(
      engine.streamAgentTurn(viewer, { messages: [user('Remove checks from orders')] }),
    ).rejects.toBeInstanceOf(PermissionDenied)

    expect(await readFile(sidecarPath, 'utf8')).toBe(sidecarBefore)
  })

  test('redacts secrets in save_model blocking check failures, SQL errors, downstream check outputs, get_model, and stored turn records', async () => {
    const { model, prompts } = scriptedModel([
      step({
        tool: 'save_model',
        input: {
          name: 'leaky_own',
          sql: `select * from (values ('${SECRET}'), ('${SECRET}')) t(token)`,
          checks: [{ id: 'unique_token', kind: 'unique', columns: ['token'], onFail: 'block' }],
        },
      }),
      step({
        tool: 'save_model',
        input: {
          name: 'leaky_syntax',
          sql: `select '${SECRET}' from ???`,
        },
      }),
      step({
        tool: 'save_model',
        input: {
          name: 'upstream',
          sql: `select * from (values ('${SECRET}'), ('${SECRET}')) t(token)`,
        },
      }),
      step({
        tool: 'get_model',
        input: { name: 'downstream' },
      }),
      step({ text: 'Finished check probes.' }),
    ])

    const secrets = memorySecrets()
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      secrets,
      languageModel: async () => model,
    })
    const { spec } = keyApi(SECRET)
    await engine.saveConnector(owner, spec())
    await engine.createSource(owner, {
      id: 'keyed',
      name: 'Keyed',
      connector: 'keyed',
      config: { key: SECRET },
    })
    await engine.saveModel(owner, 'upstream', "select 'ok' as token")
    await engine.saveModel(owner, 'downstream', 'select token from models.upstream', {
      checks: [
        { id: 'unique_token', kind: 'unique', columns: ['token'], onFail: 'block' },
        {
          id: 'token_check',
          kind: 'sql',
          sql: `select token from {{this}} where token = '${SECRET}'`,
          onFail: 'block',
        },
      ],
    })

    const { turnId } = await converse(engine, { messages: [user('Run model check probes')] })

    const ownFailure = JSON.stringify(toolOutput(prompts[1], 'save_model'))
    expect(ownFailure).not.toContain(SECRET)
    expect(ownFailure).toContain('***')

    const syntaxFailure = JSON.stringify(toolOutput(prompts[2], 'save_model'))
    expect(syntaxFailure).not.toContain(SECRET)

    const downstreamSave = JSON.stringify(toolOutput(prompts[3], 'save_model'))
    expect(downstreamSave).not.toContain(SECRET)
    expect(downstreamSave).toContain('***')

    const modelRead = JSON.stringify(toolOutput(prompts[4], 'get_model'))
    expect(modelRead).not.toContain(SECRET)
    expect(modelRead).toContain('***')

    const kept = await engine.keptValueChanges(owner, turnId)
    expect(kept.kind).toBe('kept')
    expect(JSON.stringify(kept)).not.toContain(SECRET)
    expect(JSON.stringify(kept)).toContain('***')

    const server = serveTestEngine(engine, 't', anyoneAs(viewer))
    const httpText = await (
      await fetch(`http://127.0.0.1:${server.port}/api/turns/${turnId}/value-changes`, {
        headers: { authorization: 'Bearer t' },
      })
    ).text()
    expect(httpText).not.toContain(SECRET)
    expect(httpText).toContain('***')
  })

  test('masks numeric secrets in offending sample rows and refuses symlink sidecars on write', async () => {
    const numericSecret = '987654321012'
    const { engine } = await keyedEngine(numericSecret)

    const caught = await engine
      .saveModel(
        owner,
        'pins',
        `select ${numericSecret}::bigint as pin, ${numericSecret}::bigint as dup union all select ${numericSecret}::bigint, ${numericSecret}::bigint`,
        {
          checks: [{ id: 'unique_pin', kind: 'unique', columns: ['pin'], onFail: 'block' }],
        },
      )
      .catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).not.toContain(numericSecret)
    expect(message).toContain('***')

    const outside = join(workspaceOf(engine).root, 'outside-target.txt')
    await writeFile(outside, 'keep me intact\n')
    const linkPath = join(workspaceOf(engine).root, 'models', 'linked.json')
    await symlink(outside, linkPath)

    await expect(
      engine.saveModel(owner, 'linked', 'select 1 as id', {
        checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'] }],
      }),
    ).rejects.toThrow('link')
    expect(await readFile(outside, 'utf8')).toBe('keep me intact\n')
    expect(await workspaceOf(engine).model('linked')).toBeUndefined()
  })
})
