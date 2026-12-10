import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from './workspace.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function emptyWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'etlo-stamped-'))
  roots.push(root)
  return new Workspace(root)
}

describe('Workspace stamped file cache', () => {
  test('follows symlink target edits in source() and fails closed on ENOTDIR', async () => {
    const workspace = await emptyWorkspace()
    const targetDir = await mkdtemp(join(tmpdir(), 'etlo-symlink-target-'))
    roots.push(targetDir)
    const targetFile = join(targetDir, 'crm.json')
    await writeFile(targetFile, JSON.stringify({ id: 'crm', name: 'CRM v1', connector: 'demo', config: {} }))
    await mkdir(join(workspace.root, 'sources'), { recursive: true })
    await symlink(targetFile, join(workspace.root, 'sources', 'crm.json'))
    expect((await workspace.source('crm'))?.name).toBe('CRM v1')

    await writeFile(targetFile, JSON.stringify({ id: 'crm', name: 'CRM v2', connector: 'demo', config: {} }))
    expect((await workspace.source('crm'))?.name).toBe('CRM v2')

    const broken = await emptyWorkspace()
    await rm(join(broken.root, 'sources'), { recursive: true, force: true })
    await writeFile(join(broken.root, 'sources'), 'not a directory')
    await expect(broken.source('crm')).rejects.toThrow(/ENOTDIR/)
  })

  test('modelsStamp tolerates a self-referential symlink in models/ without blocking unrelated models', async () => {
    const workspace = await emptyWorkspace()
    await mkdir(join(workspace.root, 'models'), { recursive: true })
    await writeFile(join(workspace.root, 'models', 'good.sql'), 'select 1 as id\n')
    const loopLink = join(workspace.root, 'models', 'checked.json')
    await symlink(loopLink, loopLink)

    const stamp = await workspace.modelsStamp()
    expect(stamp).toContain('good.sql=')
    expect(stamp).toContain('checked.json=')
  })
})
