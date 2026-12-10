import { afterEach, describe, expect, test } from 'bun:test'
import type { SidecarMode } from './engine-args'
import { RestartAllowance } from './restart-allowance'
import { Sidecar, type EngineInfo } from './sidecar'

const FAKE_ENGINE = `
const ready = JSON.stringify({ url: 'http://127.0.0.1:1', token: String(process.pid) })
process.stdin.once('data', () => console.log('ETLO_READY ' + ready))
process.stdin.on('end', () => process.exit(0))
process.stdin.resume()
`
const ENGINE_THAT_DIES = `process.exit(3)`

const SHARED: SidecarMode = {
  shared: true,
  scope: 'lan',
  host: '0.0.0.0',
  port: 1,
  origins: ['http://example.test:1'],
}

const running: Sidecar[] = []

afterEach(async () => {
  await Promise.all(running.splice(0).map((sidecar) => sidecar.close()))
})

interface Harness {
  sidecar: Sidecar
  launchedModes: SidecarMode[]
  changes: EngineInfo[]
  stopped: { count: number }
  engineScript: { source: string }
}

function harness(): Harness {
  const launchedModes: SidecarMode[] = []
  const changes: EngineInfo[] = []
  const stopped = { count: 0 }
  const engineScript = { source: FAKE_ENGINE }
  const sidecar = new Sidecar({
    log: { note: () => {}, line: () => {} },
    command: async (mode) => {
      launchedModes.push(mode)
      return {
        command: process.execPath,
        args: ['-e', engineScript.source],
        cwd: undefined,
        env: process.env,
        secretsKey: 'key',
      }
    },
    restarts: new RestartAllowance({ restarts: 3, withinMs: 5 * 60_000, nowMs: () => 0 }),
  })
  sidecar.onChange((engine) => changes.push(engine))
  sidecar.onStopped(() => stopped.count++)
  running.push(sidecar)
  return { sidecar, launchedModes, changes, stopped, engineScript }
}

function nextChange(sidecar: Sidecar) {
  return new Promise<EngineInfo>((resolve) => {
    const unsubscribe = sidecar.onChange((engine) => {
      unsubscribe()
      resolve(engine)
    })
  })
}

function nextStop(sidecar: Sidecar) {
  return new Promise<void>((resolve) => sidecar.onStopped(resolve))
}

const kill = (engine: EngineInfo) => process.kill(Number(engine.token), 'SIGKILL')

test('an engine that exits on its own is started again in the mode it ran in and announced', async () => {
  const { sidecar, launchedModes } = harness()
  await sidecar.start({ shared: false })
  const shared = await sidecar.restart(() => SHARED)

  const restarted = nextChange(sidecar)
  kill(shared)
  const engine = await restarted

  expect(engine.token).not.toBe(shared.token)
  expect(launchedModes).toEqual([{ shared: false }, SHARED, SHARED])
  expect(await sidecar.engine).toEqual(engine)
})

test('after three restarts the next exit stops the engine, and starting it again gives a fresh allowance', async () => {
  const { sidecar, stopped } = harness()
  let engine = await sidecar.start({ shared: false })
  for (let restart = 0; restart < 3; restart++) {
    const restarted = nextChange(sidecar)
    kill(engine)
    engine = await restarted
  }

  const gaveUp = nextStop(sidecar)
  kill(engine)
  await gaveUp

  expect(stopped.count).toBe(1)
  await expect(sidecar.engine).rejects.toThrow('The engine stopped')

  const started = nextChange(sidecar)
  await sidecar.startAgain()
  engine = await started
  for (let restart = 0; restart < 3; restart++) {
    const restarted = nextChange(sidecar)
    kill(engine)
    engine = await restarted
  }
  expect(stopped.count).toBe(1)
  expect(await sidecar.engine).toEqual(engine)
})

test('an engine that dies at once on every restart spends the allowance and stops', async () => {
  const { sidecar, launchedModes, engineScript, stopped } = harness()
  const engine = await sidecar.start({ shared: false })
  engineScript.source = ENGINE_THAT_DIES

  const gaveUp = nextStop(sidecar)
  kill(engine)
  await gaveUp

  expect(launchedModes).toHaveLength(4)
  expect(stopped.count).toBe(1)
})

test('an exit the app asked for, by a restart in a new mode or by closing, starts nothing', async () => {
  const { sidecar, launchedModes, changes } = harness()
  await sidecar.start({ shared: false })
  await sidecar.restart(() => SHARED)
  await sidecar.close()
  await sidecar.engine.catch(() => undefined)

  expect(launchedModes).toEqual([{ shared: false }, SHARED])
  expect(changes).toHaveLength(2)
})

test('an engine that never became ready is not restarted on top of the fallback', async () => {
  const { sidecar, launchedModes, engineScript, stopped } = harness()
  await sidecar.start({ shared: false })
  engineScript.source = ENGINE_THAT_DIES

  await expect(sidecar.restart(() => SHARED)).rejects.toThrow()
  await sidecar.engine.catch(() => undefined)

  expect(launchedModes).toEqual([{ shared: false }, SHARED, { shared: false }])
  expect(stopped.count).toBe(0)
})

test("the engine's ready line hands its local MCP server listener, or why it could not listen, to the app", async () => {
  const { sidecar, engineScript } = harness()
  const error = 'Port 4324 on 127.0.0.1 is already in use'
  engineScript.source = FAKE_ENGINE.replace(
    'token: String(process.pid) }',
    `token: String(process.pid), mcp: { error: ${JSON.stringify(error)} } }`,
  )
  const engine = await sidecar.start({ shared: false, mcpPort: 4324 })
  expect(engine.mcp).toEqual({ error })

  engineScript.source = FAKE_ENGINE
  const without = await sidecar.restart(() => ({ shared: false }))
  expect(without.mcp).toBeUndefined()
})

test('a restart asked for while another one runs builds its mode on the one that restart set', async () => {
  const { sidecar, launchedModes } = harness()
  await sidecar.start({ shared: false })

  const sharing = sidecar.restart(() => SHARED)
  const localMcpServer = sidecar.restart((current) => ({ ...current, mcpPort: 4324 }))
  await Promise.all([sharing, localMcpServer])

  expect(launchedModes).toEqual([{ shared: false }, SHARED, { ...SHARED, mcpPort: 4324 }])
  expect(sidecar.mode).toEqual({ ...SHARED, mcpPort: 4324 })
})

describe('RestartAllowance', () => {
  const MINUTE_MS = 60_000
  function allowance() {
    const clock = { nowMs: 0 }
    const made = new RestartAllowance({ restarts: 3, withinMs: 5 * MINUTE_MS, nowMs: () => clock.nowMs })
    return { allowance: made, clock }
  }

  test('grants three restarts within five minutes and refuses the fourth', () => {
    const { allowance: made, clock } = allowance()
    expect(made.take()).toBe('granted')
    clock.nowMs = MINUTE_MS
    expect(made.take()).toBe('granted')
    clock.nowMs = 2 * MINUTE_MS
    expect(made.take()).toBe('granted')
    clock.nowMs = 4 * MINUTE_MS
    expect(made.take()).toBe('spent')
  })

  test('a restart more than five minutes ago no longer counts', () => {
    const { allowance: made, clock } = allowance()
    made.take()
    clock.nowMs = MINUTE_MS
    made.take()
    made.take()
    clock.nowMs = 5 * MINUTE_MS
    expect(made.take()).toBe('granted')
    expect(made.take()).toBe('spent')
  })

  test('a refused restart does not count against the next window', () => {
    const { allowance: made, clock } = allowance()
    made.take()
    made.take()
    made.take()
    clock.nowMs = 4 * MINUTE_MS
    expect(made.take()).toBe('spent')
    clock.nowMs = 5 * MINUTE_MS
    expect(made.take()).toBe('granted')
  })

  test('renewing gives the whole allowance back', () => {
    const { allowance: made } = allowance()
    made.take()
    made.take()
    made.take()
    made.renew()
    expect([made.take(), made.take(), made.take(), made.take()]).toEqual([
      'granted',
      'granted',
      'granted',
      'spent',
    ])
  })
})
