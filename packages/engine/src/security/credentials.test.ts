import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import { secretsSavedIn } from '../connectors/host-binding.ts'
import {
  cleanup,
  metaOf,
  openTestEngine,
  owner,
  recordingLogger,
  registryOf,
  saveSourceSecrets,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer, keyApi, step } from './fixtures.ts'

afterEach(cleanup)

describe('token exchange', () => {
  function quotingTokenEndpoint() {
    const server = localServer(async (request) => {
      const fields = new URLSearchParams(await request.text())
      const quoted = `refresh token ${fields.get('refresh_token')} of client secret ${fields.get('client_secret')}`
      return Response.json(
        { error: 'invalid_grant', error_description: `${quoted} is invalid` },
        { status: 400 },
      )
    })
    const spec = {
      id: 'oauthed',
      name: 'OAuthed',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [
        { key: 'client_id', label: 'Client id', type: 'string' },
        { key: 'client_secret', label: 'Client secret', type: 'secret' },
        { key: 'refresh_token', label: 'Refresh token', type: 'secret' },
      ],
      auth: {
        type: 'token_exchange',
        url: `http://127.0.0.1:${server.port}/oauth/token`,
        credentials: {
          type: 'refresh_token',
          clientId: '{{ config.client_id }}',
          clientSecret: '{{ secrets.client_secret }}',
          refreshToken: 'refresh_token',
        },
      },
      streams: [
        {
          name: 'items',
          path: '/items',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    }
    return { spec }
  }

  test('a refused exchange fails the check, the sync and the test without the client secret or refresh token', async () => {
    const credentials = { client_secret: 'CLIENTSECRET123', refresh_token: 'REFRESHTOKEN123' }
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({ allowPrivateNetwork: true, log })
    const { spec } = quotingTokenEndpoint()
    await engine.saveConnector(owner, spec)

    const created = await engine
      .createSource(owner, {
        name: 'OAuthed',
        connector: 'oauthed',
        config: { client_id: 'app', ...credentials },
      })
      .catch((e: Error) => e)
    expect((created as Error).message).toContain('the token endpoint refused the credentials (HTTP 400')

    await workspaceOf(engine).saveSource({
      id: 'oauthed',
      name: 'OAuthed',
      connector: 'oauthed',
      config: { client_id: 'app' },
    })
    await saveSourceSecrets(engine, 'oauthed', credentials)
    const outcome = await engine.sync(owner, 'oauthed')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('refresh token *** of client secret ***')

    await engine.saveConnectorTestSettings(owner, 'oauthed', {
      config: { client_id: 'app' },
      secrets: credentials,
    })
    const tested = await engine.testConnector(owner, 'oauthed')
    expect(JSON.stringify(tested)).toContain('the token endpoint refused the credentials')

    const texts = [
      (created as Error).message,
      outcome.error!,
      JSON.stringify(tested),
      JSON.stringify(metaOf(engine).syncRuns.latestRuns()),
      JSON.stringify(metaOf(engine).syncRuns.trace('oauthed')),
      ...lines.map((line) => line.message),
    ]
    for (const text of texts) {
      for (const secret of Object.values(credentials)) expect(text).not.toContain(secret)
    }
  })

  test("a connector can replace only its own secret settings, never the record of the hosts they're bound to", async () => {
    const engine = await openTestEngine()
    const demo = await registryOf(engine).get('demo')
    const secrets = secretsSavedIn('demo')
    const access = await engine['binding'].access({ connector: demo, config: {}, secrets })
    const options = { label: 'demo', access, signal: new AbortController().signal }
    const replaced = registryOf(engine).inSession(demo, options, (_session, ctx) =>
      ctx.secretReplaced!('_hosts', '["evil.example"]'),
    )
    await expect(replaced).rejects.toThrow('not one of the connector')
    expect(await engine['options'].secrets.get('demo', '_hosts')).toBeNull()
  })

  test('a session access opens only a session of the connector its hosts and secrets were released for', async () => {
    const engine = await openTestEngine()
    const demo = await registryOf(engine).get('demo')
    const secrets = secretsSavedIn('demo')
    const access = await engine['binding'].access({ connector: demo, config: {}, secrets })
    const csv = await registryOf(engine).get('csv')
    const options = { label: 'csv', access, signal: new AbortController().signal }
    const opened = registryOf(engine).inSession(csv, options, async () => 'opened')
    await expect(opened).rejects.toThrow('An access released for connector "demo"')
  })
})

describe('signed JWT credentials', () => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString()
  const keyLines = pem.split('\n').filter((line) => line.length > 20 && !line.startsWith('-----'))
  const keyFile = '$parseJson(secrets.key_file)'

  function quotingServiceAccount(claims: Record<string, string>) {
    const server = localServer(async (request) => {
      const assertion = new URLSearchParams(await request.text()).get('assertion')
      return Response.json(
        { error: 'invalid_grant', error_description: `bad assertion ${assertion}` },
        { status: 400 },
      )
    })
    return {
      id: 'service_account',
      name: 'Service account',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [{ key: 'key_file', label: 'Service account key (JSON)', type: 'secret' }],
      auth: {
        type: 'token_exchange',
        url: `http://127.0.0.1:${server.port}/token`,
        credentials: { type: 'jwt_bearer', algorithm: 'RS256', key: `{{ ${keyFile}.private_key }}`, claims },
      },
      streams: [
        {
          name: 'items',
          path: '/items',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    }
  }

  async function failedTexts(spec: Record<string, unknown>, keyFileText: string) {
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({ allowPrivateNetwork: true, log })
    await engine.saveConnector(owner, spec)
    const created = await engine
      .createSource(owner, { name: 'SA', connector: 'service_account', config: { key_file: keyFileText } })
      .catch((e: Error) => e)
    expect(created).toBeInstanceOf(Error)
    await workspaceOf(engine).saveSource({ id: 'sa', name: 'SA', connector: 'service_account', config: {} })
    await saveSourceSecrets(engine, 'sa', {
      key_file: keyFileText,
    })
    const outcome = await engine.sync(owner, 'sa')
    expect(outcome.status).toBe('failed')
    await engine.saveConnectorTestSettings(owner, 'service_account', {
      config: {},
      secrets: { key_file: keyFileText },
    })
    const tested = await engine.testConnector(owner, 'service_account')
    const texts = [
      (created as Error).message,
      outcome.error!,
      JSON.stringify(tested),
      JSON.stringify(metaOf(engine).syncRuns.latestRuns()),
      JSON.stringify(metaOf(engine).syncRuns.trace('sa')),
      ...lines.map((line) => line.message),
    ]
    return { texts, error: outcome.error! }
  }

  test('a refused assertion fails the check, the sync and the test without the private key or the assertion', async () => {
    const keyFileText = JSON.stringify({
      private_key: pem,
      client_email: 'reader@acme.iam.gserviceaccount.com',
    })
    const spec = quotingServiceAccount({
      iss: `{{ ${keyFile}.client_email }}`,
      aud: 'https://oauth2.example/token',
    })

    const { texts, error } = await failedTexts(spec, keyFileText)

    expect(error).toContain('the token endpoint refused the credentials (HTTP 400')
    expect(error).toContain('bad assertion ***')
    for (const text of texts) {
      for (const line of keyLines) expect(text).not.toContain(line)
      expect(text).not.toContain('eyJ0eXAiOiJKV1Qi')
    }
  })

  test('an expression that quotes the private key in its failure leaves it out of every message', async () => {
    const keyFileText = JSON.stringify({ private_key: pem })
    const spec = quotingServiceAccount({ iss: `{{ -(${keyFile}.private_key) }}` })

    const { texts, error } = await failedTexts(spec, keyFileText)

    expect(error).toContain('auth.credentials.claims.iss')
    for (const text of texts) {
      for (const line of keyLines) expect(text).not.toContain(line)
    }
  })

  test('a private key that is no PKCS#8 key is refused by its form, never quoted', async () => {
    const pkcs1 = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs1', format: 'pem' })
      .toString()
    const lines = pkcs1.split('\n').filter((line) => line.length > 20 && !line.startsWith('-----'))
    const spec = quotingServiceAccount({ iss: 'x' })

    const { texts, error } = await failedTexts(spec, JSON.stringify({ private_key: pkcs1 }))

    expect(error).toContain('not an unencrypted PKCS#8 key')
    for (const text of texts) {
      for (const line of lines) expect(text).not.toContain(line)
    }
  })
})

describe('a connector test that cannot run', () => {
  test('shows the requests it would send with the saved secret as its placeholder, and sends none', async () => {
    const secret = 'SUPERSECRETKEY123'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec, hits } = keyApi(secret)
    const region = { key: 'region', label: 'Region', type: 'string', required: true }
    const keyed = spec()
    await engine.saveConnector(owner, { ...keyed, config: [...keyed.config, region] })
    await engine.saveConnectorTestSettings(owner, 'keyed', { secrets: { key: secret } })

    const outcome = await engine.testConnector(owner, 'keyed')
    expect(outcome.status).toBe('needs_settings')
    const shown = JSON.stringify(outcome)
    expect(shown).toContain('api_key={{ secrets.key }}')
    expect(shown).not.toContain(secret)
    expect(hits).toEqual([])
  })
})

describe("test_connector's pickers and account", () => {
  test('a refused key the API quotes back is masked in the option and account errors the agent reads', async () => {
    const secret = 'REVOKEDKEY456'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec } = keyApi('the-right-key')
    const keyed = spec()
    const schema = { type: 'object', properties: { id: { type: 'integer' } } }
    await engine.saveConnector(owner, {
      ...keyed,
      config: [
        ...keyed.config,
        {
          key: 'items',
          label: 'Items',
          type: 'list',
          options: { stream: 'item_list', value: '{{ record.id }}' },
        },
      ],
      account: { stream: 'me', id: '{{ record.id }}', label: '{{ record.id }}' },
      streams: [
        ...keyed.streams,
        { name: 'me', hidden: true, single: true, path: '/me', schema },
        { name: 'item_list', hidden: true, path: '/items', schema },
      ],
    })
    await engine.saveConnectorTestSettings(owner, 'keyed', { secrets: { key: secret } })
    const script = [step({ tool: 'test_connector', input: { id: 'keyed' } }), step({ text: 'Done.' })]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const agent = buildAgent(engine, model, { principal: owner, timezone: UTC })
    const result = await agent.stream({ prompt: 'Test the connector' })
    await result.consumeStream()

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('"account":{"label":null,"error":"HTTP 401 from')
    expect(transcript).toContain('"pickers":[{"field":"items","options":[],"error":"HTTP 401 from')
    expect(transcript).toContain('invalid api_key ***')
    expect(transcript).not.toContain(secret)
  })
})
