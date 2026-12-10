import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const desktop = new URL('..', import.meta.url).pathname
const require = createRequire(import.meta.url)

export function electronEnv(
  extra: Record<string, string>,
  inherited: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  // Electron: ELECTRON_RUN_AS_NODE, which a shell started by an Electron app may carry, starts it as plain Node.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = inherited
  return { ...env, ...extra }
}

export async function prepareElectron(): Promise<string> {
  // Bun: runs Electron's postinstall, which fetches its binary, only when Electron is a trusted dependency.
  const electronDir = dirname(require.resolve('electron/package.json'))
  if (!existsSync(join(electronDir, 'path.txt'))) {
    await Bun.spawn(['node', join(electronDir, 'install.js')], { stdio: ['inherit', 'inherit', 'inherit'] })
      .exited
  }
  const build = Bun.spawn(['bun', 'scripts/build-electron.ts'], {
    cwd: desktop,
    stdio: ['inherit', 'inherit', 'inherit'],
  })
  if ((await build.exited) !== 0) {
    throw new Error("Electron's main process didn't build; the errors above say where.")
  }
  const electronPath: string = require('electron')
  return electronPath
}
