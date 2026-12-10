import { electronEnv, prepareElectron } from './electron-dev'

const root = new URL('..', import.meta.url).pathname

const uiBuild = Bun.spawn(['bunx', 'vite', 'build'], { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] })
const [uiExit, electronPath] = await Promise.all([uiBuild.exited, prepareElectron()])
if (uiExit !== 0) {
  throw new Error("The UI didn't build; the errors above say where.")
}

const electron = Bun.spawn([electronPath, '.'], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit'],
  env: electronEnv({ BUN_PATH: process.execPath }),
})

function stop() {
  electron.kill()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.exit(await electron.exited)
