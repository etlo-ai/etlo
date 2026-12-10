import { readFileSync, rmSync, writeFileSync } from 'node:fs'

export class ConnectorPids {
  private readonly live = new Set<number>()

  constructor(private readonly file: string) {}

  get marker() {
    return ['--pids', this.file]
  }

  added(pid: number) {
    this.live.add(pid)
    this.write()
  }

  removed(pid: number) {
    this.live.delete(pid)
    this.write()
  }

  endLeftovers() {
    // Windows: there is no ps to read a pid's command line with.
    if (process.platform === 'win32') return
    for (const pid of this.recorded()) {
      if (this.isLeftover(pid)) this.kill(pid)
    }
    rmSync(this.file, { force: true })
  }

  private recorded() {
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      return []
    }
    // Node: process.kill(0, …) signals every process in the engine's own group, and an empty line reads as Number('') = 0.
    return text
      .split('\n')
      .map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
  }

  private isLeftover(pid: number) {
    const listed = Bun.spawnSync(['ps', '-ww', '-o', 'args=', '-p', String(pid)])
    const commandLine = listed.stdout.toString().trim()
    return commandLine.endsWith(this.marker.join(' '))
  }

  private kill(pid: number) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }

  private write() {
    writeFileSync(this.file, [...this.live].join('\n'))
  }
}
