import { app } from 'electron'
import { ElectronBrowserHost } from '../electron/browser-host'
import { HostLink } from '../electron/host-link'

const {
  ETLO_TEST_ENGINE_URL: url,
  ETLO_TEST_ENGINE_TOKEN: token,
  ETLO_TEST_USER_DATA: userData,
} = process.env
if (!url || !token || !userData) {
  console.error('host-main needs ETLO_TEST_ENGINE_URL, ETLO_TEST_ENGINE_TOKEN and ETLO_TEST_USER_DATA')
  app.exit(1)
} else {
  app.setPath('userData', userData)
  void app.whenReady().then(() => {
    app.dock?.hide()
    const engines = {
      onChange(listener: (engine: { url: string; token: string }) => void) {
        listener({ url, token })
        return () => {}
      },
    }
    const log = (level: string, message: string) => console.error(`[${level}] ${message}`)
    const link = new HostLink({ host: new ElectronBrowserHost(), engines, log })
    app.on('will-quit', () => link.close())
  })
}
