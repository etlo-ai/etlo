import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, onCleanup } from '../testing/harness.ts'

afterEach(cleanup)

const SECRET = 'printed-secret-7'

const moduleAt = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)

function printingConnector() {
  return `
    import { defineConnector } from ${JSON.stringify(import.meta.resolve('@etlo/connector-sdk'))}
    export const printing = defineConnector({
      id: 'test_printing',
      name: 'Printing',
      version: '1.0.0',
      description: 'test',
      hosts: [],
      configFields: [{ key: 'token', label: 'Token', type: 'secret' }],
      discover: async () => [{ name: 'items', primaryKey: ['id'], syncMode: 'snapshot', columns: { id: 'BIGINT' } }],
      async *read(ctx) {
        console.log('stdout holds ' + ctx.secrets.token)
        console.error('stderr holds ' + ctx.secrets.token)
        yield { type: 'records', records: [{ id: 1 }] }
      },
    })
  `
}

function printingEntry() {
  return `
    import { runConnectorProcess } from ${moduleAt('../connector-side/connector-process.ts')}
    import { printing } from './printing.ts'
    void runConnectorProcess([printing])
  `
}

function engineSyncingPrinting(dir: string) {
  return `
    const { cleanup, openTestEngine, owner, recordingLogger, saveSourceSecrets, workspaceOf } = await import(${moduleAt('../testing/harness.ts')})
    const { SubprocessLauncher } = await import(${moduleAt('./subprocess-launcher.ts')})
    const { printing } = await import(${JSON.stringify(join(dir, 'printing.ts'))})
    const { log, lines } = recordingLogger()
    const launcher = new SubprocessLauncher({ testEntry: ${JSON.stringify(join(dir, 'entry.ts'))} })
    const engine = await openTestEngine({ connectors: [printing], launcher, log })
    await workspaceOf(engine).saveSource({ id: 'printing', name: 'printing', connector: 'test_printing', config: {} })
    await saveSourceSecrets(engine, 'printing', { token: ${JSON.stringify(SECRET)} })
    const outcome = await engine.sync(owner, 'printing')
    console.log(JSON.stringify({ outcome, lines }))
    await cleanup()
  `
}

test("what a connector prints on its stdout and stderr reaches no log line and no error: a secret it prints is nowhere in the engine's output", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-printing-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'printing.ts'), printingConnector())
  await writeFile(join(dir, 'entry.ts'), printingEntry())

  const engine = Bun.spawn([process.execPath, '-e', engineSyncingPrinting(dir)], {
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(engine.stdout).text(),
    new Response(engine.stderr).text(),
    engine.exited,
  ])

  expect(`${stdout}${stderr}`).not.toContain(SECRET)
  expect(exitCode).toBe(0)
  expect(JSON.parse(stdout)).toMatchObject({ outcome: { status: 'succeeded', records: 1 } })
})
