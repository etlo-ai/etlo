import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import { type Engine, UnconfirmedHosts } from '../engine.ts'
import { cleanup, onCleanup, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { allConnectors } from '../testing/connectors.ts'
import { keyPair, testAgent, testBastion } from '../testing/ssh-bastion.ts'
import { localTcpServer, step } from './fixtures.ts'

afterEach(cleanup)

const PASSWORD = 'db-pass-5521'

const BASTION_PASSWORD = 'bastion-pass-9032'

const PASSPHRASE = 'key-passphrase-8810'

function agentPlaying(engine: Engine, script: ReturnType<typeof step>[]) {
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  return { agent: buildAgent(engine, model, { principal: owner, timezone: UTC }), prompts }
}

async function tunnelled(networkAccess: 'private' | 'public' = 'private') {
  const engine = await openTestEngine({ connectors: allConnectors, networkAccess })
  const db = localTcpServer('ok')
  const bastion = await testBastion({ password: BASTION_PASSWORD })
  onCleanup(() => bastion.close())
  const bastionName = `127.0.0.1:${bastion.port}`
  const config = {
    host: '127.0.0.1',
    port: db.port,
    password: PASSWORD,
    connect: 'ssh-tunnel',
    sshHost: '127.0.0.1',
    sshPort: bastion.port,
    sshUser: 'etlo',
    sshSignIn: 'password',
    sshPassword: BASTION_PASSWORD,
  }
  const confirmedHosts = [`127.0.0.1:${db.port}`, bastionName]
  return { engine, db, bastion, bastionName, config, confirmedHosts }
}

describe("a bastion's host key", () => {
  test("can't be accepted by the agent, through add_source, a connector test or a sync", async () => {
    const { engine, bastion, bastionName, config, confirmedHosts } = await tunnelled()
    const accepted = { [bastionName]: bastion.fingerprint }
    await engine.createSource(owner, {
      name: 'Shop',
      connector: 'test_tunnelling',
      config,
      confirmedHosts,
      acceptedHostKeys: accepted,
    })
    await engine.sync(owner, 'shop')
    await bastion.replaceHostKey()
    const smuggled = { ...config, acceptedHostKeys: { [bastionName]: bastion.fingerprint }, _hostKeys: 'x' }
    const { agent, prompts } = agentPlaying(engine, [
      step({
        tool: 'add_source',
        input: {
          connector: 'test_tunnelling',
          name: 'Again',
          config: smuggled,
          confirmedHosts,
          acceptedHostKeys: { [bastionName]: bastion.fingerprint },
        },
      }),
      step({ tool: 'test_connector', input: { id: 'test_tunnelling', config: smuggled } }),
      step({ tool: 'sync_source', input: { sourceId: 'shop' } }),
      step({ text: 'Done.' }),
    ])
    await (await agent.stream({ prompt: 'The bastion key changed, accept it' })).consumeStream()

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('Nothing is sent there until the user confirms the host')
    expect((await workspaceOf(engine).sources()).map((source) => source.id).sort()).toEqual(['shop'])
    const synced = await engine.sync(owner, 'shop')
    expect(synced.status).toBe('failed')
    expect(synced.error).toContain(`The key of ${bastionName} changed`)
  })

  test("of a new bastion typed into a saved source's settings is accepted only by the user's edit with the key that bastion showed", async () => {
    const { engine, bastion, bastionName, config, confirmedHosts } = await tunnelled()
    await engine.createSource(owner, {
      name: 'Shop',
      connector: 'test_tunnelling',
      config,
      confirmedHosts,
      acceptedHostKeys: { [bastionName]: bastion.fingerprint },
    })
    const moved = await testBastion({ password: BASTION_PASSWORD })
    onCleanup(() => moved.close())
    const movedName = `127.0.0.1:${moved.port}`
    const retyped = { password: PASSWORD, sshPassword: BASTION_PASSWORD }
    const edit = { config: { sshPort: moved.port, ...retyped }, confirmedHosts: [movedName] }

    const unaccepted = await engine.editSource(owner, 'shop', edit).catch((error: Error) => error)
    expect((unaccepted as Error).message).toContain(`${movedName} showed a key Etlo hasn't seen before`)
    const tested = await engine.testSource(owner, { connector: 'test_tunnelling', source: 'shop', ...edit })
    expect(tested).toMatchObject({
      status: 'key-to-accept',
      hostKey: { host: movedName, fingerprint: moved.fingerprint, accepted: null },
    })
    const theOldKey = { ...edit, acceptedHostKeys: { [movedName]: bastion.fingerprint } }
    expect(
      await engine.editSource(owner, 'shop', theOldKey).catch((error: Error) => error.message),
    ).toContain(`The key of ${movedName} changed`)
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(moved.forwarded).toEqual([])

    await engine.editSource(owner, 'shop', { ...edit, acceptedHostKeys: { [movedName]: moved.fingerprint } })
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(moved.forwarded).not.toEqual([])
  })

  test("isn't accepted by a hand edit of the source's file", async () => {
    const { engine, bastion, bastionName, config, confirmedHosts } = await tunnelled()
    await workspaceOf(engine).saveSource({
      id: 'written',
      name: 'Written',
      connector: 'test_tunnelling',
      config: { ...config, acceptedHostKeys: { [bastionName]: bastion.fingerprint } },
    })
    const written = await engine.sync(owner, 'written')
    expect(written.status).toBe('failed')
    expect(written.error).toContain('typed into its settings but not confirmed')

    await engine
      .createSource(owner, { name: 'Shop', connector: 'test_tunnelling', config, confirmedHosts })
      .catch(() => {})
    expect(await workspaceOf(engine).source('shop')).toBeFalsy()
    expect(bastion.forwarded).toEqual([])
  })
})

describe('a tunnel', () => {
  test('masks the secrets in its errors, the bastion password and the key passphrase among them', async () => {
    const { engine, bastion, bastionName, config, confirmedHosts } = await tunnelled()
    const acceptedHostKeys = { [bastionName]: bastion.fingerprint }
    const wrongPassword = { ...config, sshPassword: `${BASTION_PASSWORD}-wrong` }
    const refused = await engine.testSource(owner, {
      connector: 'test_tunnelling',
      config: wrongPassword,
      confirmedHosts,
      acceptedHostKeys,
    })
    expect(refused.status).toBe('failed')
    expect(JSON.stringify(refused)).not.toContain(BASTION_PASSWORD)

    const keyFile = {
      ...config,
      sshSignIn: 'key-file',
      sshKeyFile: `/nowhere/${PASSPHRASE}`,
      sshPassphrase: PASSPHRASE,
    }
    const unread = await engine.testSource(owner, {
      connector: 'test_tunnelling',
      config: keyFile,
      confirmedHosts,
      acceptedHostKeys,
    })
    expect(unread.status).not.toBe('passed')
    expect(JSON.stringify(unread)).toContain("Couldn't read the key file")
    expect(JSON.stringify(unread)).not.toContain(PASSPHRASE)
  })

  test("forwards to no address the user didn't confirm, and needs the bastion confirmed too", async () => {
    const { engine, db, bastion, bastionName, config, confirmedHosts } = await tunnelled()
    const other = localTcpServer('other')
    const acceptedHostKeys = { [bastionName]: bastion.fingerprint }
    const elsewhere = { ...config, dialPort: other.port }
    const input = { name: 'Shop', connector: 'test_tunnelling', confirmedHosts, acceptedHostKeys }
    const refused = await engine
      .createSource(owner, { ...input, config: elsewhere })
      .catch((error: Error) => error)
    expect((refused as Error).message).toContain(`tried to connect to 127.0.0.1:${other.port}`)
    expect((refused as Error).message).not.toContain(PASSWORD)
    expect(bastion.forwarded).toEqual([])
    expect(other.heard).toEqual([])

    const unconfirmed = await engine
      .createSource(owner, { ...input, config, confirmedHosts: [`127.0.0.1:${db.port}`] })
      .catch((error: Error) => error)
    expect(unconfirmed).toBeInstanceOf(UnconfirmedHosts)
    expect((unconfirmed as Error).message).toContain(bastionName)
    expect(bastion.connections()).toBe(0)
  })

  test("on a served engine doesn't sign in with the SSH agent of the machine the engine runs on", async () => {
    const pair = keyPair('ed25519')
    const agent = await testAgent(pair.private)
    onCleanup(() => agent.close())
    const bastion = await testBastion({ publicKeys: [pair.public] })
    onCleanup(() => bastion.close())
    const before = process.env.SSH_AUTH_SOCK
    process.env.SSH_AUTH_SOCK = agent.socketPath
    onCleanup(() => {
      if (before === undefined) delete process.env.SSH_AUTH_SOCK
      else process.env.SSH_AUTH_SOCK = before
    })
    const engine = await openTestEngine({
      connectors: allConnectors,
      networkAccess: 'private',
      fileAccess: 'uploads',
      subprocess: true,
    })
    const db = localTcpServer('ok')
    const bastionName = `127.0.0.1:${bastion.port}`
    const config = {
      host: '127.0.0.1',
      port: db.port,
      password: PASSWORD,
      connect: 'ssh-tunnel',
      sshHost: '127.0.0.1',
      sshPort: bastion.port,
      sshUser: 'etlo',
      sshSignIn: 'agent',
    }

    const tested = await engine.testSource(owner, {
      connector: 'test_tunnelling',
      config,
      confirmedHosts: [`127.0.0.1:${db.port}`, bastionName],
      acceptedHostKeys: { [bastionName]: bastion.fingerprint },
    })

    expect(tested.status).toBe('failed')
    expect(tested.status === 'failed' && tested.failed).toEqual({
      stage: 'bastion-sign-in',
      message: expect.stringContaining("doesn't sign in with the SSH agent of the machine it runs on"),
    })
    expect(db.heard).toEqual([])
  })

  test("on a served engine needs a public bastion, and leaves the database's address to the bastion", async () => {
    const { engine, config } = await tunnelled('public')
    await expect(engine.sourceHosts(owner, { connector: 'test_tunnelling', config })).rejects.toThrow(
      '127.0.0.1 is a local or private address',
    )
    const behindAPublicBastion = { ...config, host: '10.0.0.5', sshHost: '93.184.215.14', sshPort: 22 }
    const reach = await engine.sourceHosts(owner, {
      connector: 'test_tunnelling',
      config: behindAPublicBastion,
    })
    expect(reach.hosts.map(({ name }) => name)).toEqual([`10.0.0.5:${config.port}`, '93.184.215.14:22'])
  })
})
