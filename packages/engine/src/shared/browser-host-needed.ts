export class BrowserHostNeeded extends Error {
  constructor(connector: string) {
    super(
      `${connector} reads a website, so it needs the desktop app: it syncs and tests only while the app is open ` +
        'on this machine. Open the desktop app and try again.',
    )
    this.name = 'BrowserHostNeeded'
  }
}
