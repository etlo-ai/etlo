import type { Level } from '@etlo/engine'
import { closeSync, mkdirSync, openSync, renameSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'

interface EngineLogOptions {
  dir: string
  echo: boolean
  maxBytes?: number
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const LEVELLED_LINE = /^\d{4}-\d\d-\d\dT\S+ (debug|info|warn|error) /
const COLOR: Record<Level, string> = {
  debug: '\x1b[2m',
  info: '\x1b[2m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
}
const RESET = '\x1b[0m'

export class EngineLog {
  private readonly path: string
  private readonly echo: boolean
  private readonly maxBytes: number
  // Electron: the process ends after will-quit without waiting on a write still on the threadpool.
  private fd: number
  private bytes: number

  constructor(options: EngineLogOptions) {
    mkdirSync(options.dir, { recursive: true })
    this.path = join(options.dir, 'engine.log')
    this.echo = options.echo
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.bytes = sizeOf(this.path)
    this.fd = openSync(this.path, 'a')
  }

  line(text: string) {
    this.append(text)
    if (this.echo) print(text, levelOf(text))
  }

  note(level: Level, message: string) {
    const text = `${new Date().toISOString()} ${level} [electron] ${message}`
    this.append(text)
    if (this.echo) print(text, level)
  }

  private append(text: string) {
    if (this.bytes > this.maxBytes) this.rotate()
    const data = `${text}\n`
    try {
      writeSync(this.fd, data)
    } catch (error) {
      console.error(`Engine log ${this.path}: ${(error as Error).message}`)
    }
    this.bytes += Buffer.byteLength(data)
  }

  private rotate() {
    closeSync(this.fd)
    try {
      renameSync(this.path, `${this.path}.1`)
    } catch (error) {
      console.error(`Could not rotate ${this.path}, appending to it instead: ${(error as Error).message}`)
    }
    this.bytes = 0
    this.fd = openSync(this.path, 'a')
  }
}

function sizeOf(path: string) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function levelOf(text: string) {
  const match = LEVELLED_LINE.exec(text)
  return match ? (match[1] as Level) : undefined
}

function print(text: string, level: Level | undefined) {
  const line = `[engine] ${text}`
  process.stdout.write(level ? `${COLOR[level]}${line}${RESET}\n` : `${line}\n`)
}
