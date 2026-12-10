import { electronEnv, prepareElectron } from './electron-dev'

const root = new URL('..', import.meta.url).pathname
const url = 'http://localhost:5173'

const electronPath = await prepareElectron()

const vite = Bun.spawn(['bunx', 'vite'], { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] })

for (let attempt = 0; ; attempt++) {
  if (
    await fetch(url).then(
      (r) => r.ok,
      () => false,
    )
  ) {
    break
  }
  if (attempt > 100) throw new Error('Vite did not start')
  await Bun.sleep(100)
}

const electron = Bun.spawn([electronPath, '.'], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit'],
  env: electronEnv({ VITE_DEV_SERVER_URL: url, BUN_PATH: process.execPath }),
})

function stop() {
  electron.kill()
  vite.kill()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
await electron.exited
vite.kill()
