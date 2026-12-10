import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, onCleanup, owner, principal } from '../testing/harness.ts'
import type { EngineEvent } from '../shared/types.ts'
import { FS_ON_THE_THREAD_POOL, History } from './history.ts'
import { DirectChanges, HeldByAgentTurn, TurnChanges } from './project-change.ts'

afterEach(cleanup)

const colleague = principal('member').subject

async function projectChanges() {
  const root = await mkdtemp(join(tmpdir(), 'etlo-project-change-'))
  onCleanup(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'models'))
  const history = new History(root, FS_ON_THE_THREAD_POOL)
  await history.init()
  onCleanup(() => history.close())
  const events: EngineEvent[] = []
  const emit = (event: EngineEvent) => {
    events.push(event)
  }
  const turn = new TurnChanges({
    history,
    emit,
    holder: () => owner.subject,
    beforeChange: async () => {},
  })
  const direct = new DirectChanges({ history, emit, held: turn })
  const write = (text: string) => () => writeFile(join(root, 'models', 'shared.sql'), text)
  return { root, history, turn, direct, write, events }
}

const paths = ['models/shared.sql']

describe('a direct change', () => {
  test('waiting in the queue is refused once a turn ahead of it records the same file, so no turn write lands between the guard and the commit', async () => {
    const { history, turn, direct, write } = await projectChanges()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const holding = history.inQueue(() => gate)
    const turns = turn.make({ paths, message: 'Turn', by: owner.subject, run: write('select 1 as turn') })
    const directly = direct.make({ paths, message: 'Saved', by: colleague, run: write('select 1 as direct') })
    release()
    await holding
    await turns
    await expect(directly).rejects.toBeInstanceOf(HeldByAgentTurn)
  })

  test("of a file the open turn holds is refused as held, whatever the change's precondition says", async () => {
    const { turn, direct, write } = await projectChanges()
    await turn.make({ paths, message: 'Turn', by: owner.subject, run: write('select 1 as turn') })
    const check = () => Promise.reject(new Error('The precondition failed'))
    const refused = direct.make({ paths, message: 'Saved', by: colleague, check, run: write('select 2') })
    await expect(refused).rejects.toBeInstanceOf(HeldByAgentTurn)
  })

  test('explicit scopes override path-derived scopes on the emitted project-changed event', async () => {
    const { root, direct, events } = await projectChanges()
    await direct.make({
      paths: ['project.json'],
      scopes: ['folders'],
      message: 'Created folder',
      by: owner.subject,
      run: () => writeFile(join(root, 'project.json'), '{"dashboardFolders":[]}'),
    })
    expect(events).toEqual([{ type: 'project-changed', scopes: ['folders'] }])
  })
})
