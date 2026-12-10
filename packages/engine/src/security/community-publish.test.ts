import { afterEach, describe, expect, test } from 'bun:test'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PermissionDenied } from '../auth/principal.ts'
import type { Logger } from '../shared/log.ts'
import {
  anyoneAs,
  cleanup,
  communityFixture,
  member,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer } from './fixtures.ts'

afterEach(cleanup)

describe('publishing to the community', () => {
  const publishable = () => ({
    id: 'helpdesk',
    name: 'Helpdesk',
    version: '1.0.0',
    description: 'Helpdesk issues.',
    category: 'developer_tools',
    setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
    streams: [
      {
        name: 'ticket',
        path: '/tickets',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { id: { type: 'string' }, updated_at: { type: 'string', format: 'date-time' } },
        },
        incremental: { cursorField: 'updated_at', param: 'since' },
        schemaDrift: 'drop',
      },
    ],
  })

  async function publishingEngine(options: { workerUrl?: string; log?: Logger } = {}) {
    const community = await communityFixture([])
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      log: options.log,
      community: { baseUrl: community.url, workerUrl: options.workerUrl ?? community.url },
    })
    expect((await engine.saveConnector(owner, publishable())).result).toMatchObject({ saved: true })
    return { engine, community }
  }

  const publish = (port: number, body: unknown = { version: '1.0.1' }) =>
    fetch(`http://127.0.0.1:${port}/api/connectors/helpdesk/publish`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  const setHandle = (port: number, handle: string | null) =>
    fetch(`http://127.0.0.1:${port}/api/settings/community`, {
      method: 'PUT',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ handle }),
    })

  test('POST /api/connectors/:id/publish and PUT /api/settings/community need manage, and the engine refuses a member', async () => {
    const { engine, community } = await publishingEngine()
    const asMember = serveTestEngine(engine, 't', anyoneAs(member))

    expect((await setHandle(asMember.port!, 'alice')).status).toBe(403)
    expect((await publish(asMember.port!)).status).toBe(403)
    await expect(engine.setCommunityHandle(member, 'alice')).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.publishConnector(member, 'helpdesk', {})).rejects.toBeInstanceOf(PermissionDenied)
    expect(community.claims).toEqual([])
    expect(community.publishes).toEqual([])
    expect(await engine.agentSettings(owner)).toMatchObject({ communityHandle: null })
  })

  test('a publish with a path-traversal, invalid, or reserved handle is refused before anything reaches the community', async () => {
    const { engine, community } = await publishingEngine()
    const asOwner = serveTestEngine(engine)

    const traversal = await publish(asOwner.port!, { version: '1.0.1', author: '../escape' })
    expect(traversal.status).toBe(200)
    expect(await traversal.json()).toEqual({
      published: false,
      commit: null,
      problems: [
        {
          path: ['author'],
          message:
            'Handle "../escape" must start with a letter or digit and use only lowercase letters, digits, hyphens or underscores.',
        },
      ],
    })

    const reserved = await publish(asOwner.port!, { version: '1.0.1', author: 'etlo' })
    expect(reserved.status).toBe(200)
    expect(await reserved.json()).toEqual({
      published: false,
      commit: null,
      problems: [
        {
          path: ['author'],
          message: 'The handle "@etlo" is reserved. Choose another.',
        },
      ],
    })

    const badSlug = await publish(asOwner.port!, { version: '1.0.1', author: 'alice', slug: '../escape' })
    expect(badSlug.status).toBe(200)
    expect(await badSlug.json()).toEqual({
      published: false,
      commit: null,
      problems: [
        {
          path: ['slug'],
          message:
            'Slug "../escape" must start with a letter or digit and use only lowercase letters, digits, or underscores.',
        },
      ],
    })
    expect(community.claims).toEqual([])
    expect(community.publishes).toEqual([])
  })

  test('a configured maintainer token never leaks in errors, logs, or settings even when the Worker echoes it', async () => {
    const secret = 'etlo-maintainer-super-secret-999'
    const echoing = localServer(async (request) => {
      const bearer = request.headers.get('authorization') ?? ''
      return Response.json({ problems: [{ path: ['spec'], message: `denied ${bearer}` }] }, { status: 401 })
    })
    const { log, lines } = recordingLogger()
    const community = await communityFixture([])
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      log,
      community: {
        baseUrl: community.url,
        workerUrl: `http://127.0.0.1:${echoing.port}`,
        maintainerToken: secret,
      },
    })
    expect((await engine.saveConnector(owner, publishable())).result).toMatchObject({ saved: true })
    const asOwner = serveTestEngine(engine)

    const settingsText = await (
      await fetch(`http://127.0.0.1:${asOwner.port!}/api/settings`, {
        headers: { authorization: 'Bearer t' },
      })
    ).text()
    expect(JSON.parse(settingsText)).toMatchObject({ communityHandle: 'etlo' })
    expect(settingsText).not.toContain(secret)

    const refused = await publish(asOwner.port!, { version: '1.0.1', slug: 'helpdesk' })
    const body = await refused.text()
    expect(refused.status).toBe(200)
    expect(JSON.parse(body)).toEqual({
      published: false,
      commit: null,
      problems: [{ path: ['spec'], message: 'denied Bearer ***' }],
    })
    expect(body).not.toContain(secret)
    for (const line of lines) expect(line.message).not.toContain(secret)
  })

  test('without a claimed handle or author a publish is refused, and nothing reaches the community', async () => {
    const { engine, community } = await publishingEngine()
    const asOwner = serveTestEngine(engine)

    const refused = await publish(asOwner.port!)

    expect(refused.status).toBe(200)
    expect(await refused.json()).toEqual({
      published: false,
      commit: null,
      problems: [{ path: ['author'], message: 'Choose a community handle to publish under.' }],
    })
    expect(community.claims).toEqual([])
    expect(community.publishes).toEqual([])
    expect(await engine.agentSettings(owner)).toMatchObject({ communityHandle: null })
  })

  test('a project connector with a stream script is refused at its script field, and nothing reaches the community', async () => {
    const { engine, community } = await publishingEngine()
    const { path: _path, ...declared } = publishable().streams[0]!
    const scripted = { ...publishable(), streams: [{ ...declared, script: 'ticket.js' }] }
    await workspaceOf(engine).saveConnectorSpec('helpdesk', scripted)
    const folder = join(workspaceOf(engine).root, 'connectors', 'helpdesk')
    await writeFile(join(folder, 'ticket.js'), 'export default async function* read() { yield [] }')
    const asOwner = serveTestEngine(engine)

    const refused = await publish(asOwner.port!, { version: '1.0.1', author: 'alice' })

    expect(refused.status).toBe(200)
    expect(await refused.json()).toEqual({
      published: false,
      commit: null,
      problems: [
        {
          path: ['spec', 'streams', 0, 'script'],
          message:
            'connector.json: streams.ticket has the script ticket.js, and a connector with a stream script stays ' +
            'in the project and is never published to the community',
        },
      ],
    })
    expect(community.claims).toEqual([])
    expect(community.publishes).toEqual([])
  })

  test('the generated publishing key never appears in an error, a log line, an event, the settings or the project, even when the Worker quotes it', async () => {
    let answers: 'problems' | 'page' = 'problems'
    let capturedToken = ''
    const echoing = localServer(async (request) => {
      const path = new URL(request.url).pathname
      if (request.method === 'POST' && path === '/handles') {
        const body = (await request.json()) as { handle: string }
        return Response.json({ handle: body.handle, claimed: true }, { status: 201 })
      }
      const bearer = request.headers.get('authorization') ?? ''
      if (bearer.startsWith('Bearer ')) capturedToken = bearer.slice('Bearer '.length)
      if (answers === 'problems') {
        return Response.json(
          { problems: [{ path: ['spec'], message: `refused ${bearer}` }] },
          { status: 400 },
        )
      }
      return new Response(`<html>bad gateway for ${bearer}</html>`, { status: 502 })
    })
    const { log, lines } = recordingLogger()
    const { engine } = await publishingEngine({ workerUrl: `http://127.0.0.1:${echoing.port}`, log })
    const events: string[] = []
    engine.on((event) => events.push(JSON.stringify(event)))
    const asOwner = serveTestEngine(engine)

    const set = await setHandle(asOwner.port!, 'alice')
    expect(set.status).toBe(200)
    const texts = [await set.text()]
    expect(JSON.parse(texts[0]!)).toMatchObject({
      claimed: true,
      settings: { communityHandle: 'alice' },
    })
    for (answers of ['problems', 'page'] as const) {
      const refused = await publish(asOwner.port!)
      const text = await refused.text()
      expect(refused.status).toBe(200)
      expect(JSON.parse(text)).toMatchObject({
        published: false,
        problems: [{ message: expect.stringContaining('***') }],
      })
      texts.push(text)
    }
    expect(capturedToken).toMatch(/^etlo_pub_/)
    const settings = await fetch(`http://127.0.0.1:${asOwner.port!}/api/settings`, {
      headers: { authorization: 'Bearer t' },
    })
    texts.push(await settings.text())

    const root = workspaceOf(engine).root
    const files = await readdir(root, { recursive: true, withFileTypes: true })
    for (const file of files) {
      if (!file.isFile()) continue
      texts.push(await readFile(join(file.parentPath, file.name), 'latin1'))
    }
    expect(files.length).toBeGreaterThan(0)
    for (const text of [...texts, ...lines.map((line) => line.message), ...events]) {
      expect(text).not.toContain(capturedToken)
    }
  })
})
