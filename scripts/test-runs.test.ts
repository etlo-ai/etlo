import { afterEach, expect, test } from 'bun:test'
import type { Subprocess } from 'bun'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { removeAbandonedRunFolders, removeInBackground, startRunFolder } from './test-runs'

const roots: string[] = []

function runFolders() {
  const root = mkdtempSync(join(tmpdir(), 'etlo-test-runs-'))
  roots.push(root)
  return root
}

async function endedPid() {
  const ended = Bun.spawn(['true'])
  await ended.exited
  return ended.pid
}

async function ended(removers: Subprocess[]) {
  await Promise.all(removers.map((remover) => remover.exited))
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("a run's folder is named for the process that runs it, and removed in the background with what the tests left", async () => {
  const root = runFolders()
  const folder = startRunFolder(root)
  mkdirSync(join(folder, 'etlo-test-abc123', '.git'), { recursive: true })
  writeFileSync(join(folder, 'etlo-test-abc123', 'etlo.json'), '{}')
  expect(basename(folder)).toStartWith(`${process.pid}-`)

  await ended([removeInBackground(folder)])
  expect(readdirSync(root)).toEqual([])
})

test("a run's folder its runner left behind is removed by the next run, and a live run's stays", async () => {
  const root = runFolders()
  mkdirSync(join(root, `${await endedPid()}-abc123`, 'etlo-test-x'), { recursive: true })
  mkdirSync(join(root, `${process.pid}-def456`))

  await ended(removeAbandonedRunFolders(root))
  expect(readdirSync(root)).toEqual([`${process.pid}-def456`])
})

test('a folder whose removal was cut short is removed again, and one still being removed is left to its remover', async () => {
  const root = runFolders()
  mkdirSync(join(root, `${await endedPid()}-removing`))
  mkdirSync(join(root, `${process.pid}-removing`))

  await ended(removeAbandonedRunFolders(root))
  expect(readdirSync(root)).toEqual([`${process.pid}-removing`])
})

test('a run leaves an entry whose name is not one a run gives its folder alone', async () => {
  const root = runFolders()
  mkdirSync(join(root, 'notes'))
  writeFileSync(join(root, `${await endedPid()}-notes.txt`), 'kept')

  await ended(removeAbandonedRunFolders(root))
  expect(readdirSync(root).toSorted()).toEqual([expect.stringMatching(/-notes\.txt$/), 'notes'])
})

test("a run leaves a file alone, even one named like an abandoned run's folder", async () => {
  const root = runFolders()
  const name = `${await endedPid()}-abc123`
  writeFileSync(join(root, name), 'a file, not a folder')

  await ended(removeAbandonedRunFolders(root))
  expect(readdirSync(root)).toEqual([name])
})

test('a run leaves what a root of run folders that is a symlink points to alone', async () => {
  const target = runFolders()
  mkdirSync(join(target, `${await endedPid()}-abc123`))
  const root = join(runFolders(), 'link')
  symlinkSync(target, root)

  await ended(removeAbandonedRunFolders(root))
  expect(readdirSync(target)).toHaveLength(1)
})

test('a run leaves a missing root of run folders alone', () => {
  expect(removeAbandonedRunFolders(join(runFolders(), 'absent'))).toEqual([])
})
