import type { Level } from '@etlo/engine'
import { closeSync, mkdirSync, openSync, renameSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'

interface EngineLogOptions {
  dir: string
  echo: boolean
  maxBytes?: number
  color?: boolean
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const LEVELLED_LINE = /^(\d{4}-\d\d-\d\dT\S+) (debug|info|warn|error) (.*)$/
const LEADING_SCOPES = /^((?:\[[^\]\r\n]+\] )+)(.*)$/
const URL_PATTERN = /https?:\/\/[^\s),]+/g

const RESET = '\x1b[0m'
const DIM = '\x1b[2m'
const CYAN = '\x1b[36m'
const BOLD_GREEN = '\x1b[1;32m'
const BRIGHT_BLUE = '\x1b[94m'
const MAGENTA = '\x1b[35m'
const YELLOW = '\x1b[33m'
const BOLD_YELLOW = '\x1b[1;33m'
const RED = '\x1b[31m'
const BOLD_RED = '\x1b[1;31m'

const LEVEL_BADGE: Record<Level, { label: string; color: string }> = {
  debug: { label: 'DEBUG', color: DIM },
  info: { label: 'INFO ', color: BOLD_GREEN },
  warn: { label: 'WARN ', color: BOLD_YELLOW },
  error: { label: 'ERROR', color: BOLD_RED },
}
const MESSAGE_COLOR: Partial<Record<Level, string>> = {
  debug: DIM,
  warn: YELLOW,
  error: RED,
}
const TAG_WIDTH = 10

export class EngineLog {
  private readonly path: string
  private readonly echo: boolean
  private readonly maxBytes: number
  private readonly color: boolean
  // Electron: the process ends after will-quit without waiting on a write still on the threadpool.
  private fd: number
  private bytes: number

  constructor(options: EngineLogOptions) {
    mkdirSync(options.dir, { recursive: true })
    this.path = join(options.dir, 'engine.log')
    this.echo = options.echo
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.color = options.color ?? !process.env.NO_COLOR
    this.bytes = sizeOf(this.path)
    this.fd = openSync(this.path, 'a')
  }

  line(text: string) {
    this.append(text)
    if (this.echo) print(text, this.color)
  }

  note(level: Level, message: string) {
    const text = `${new Date().toISOString()} ${level} [electron] ${message}`
    this.append(text)
    if (this.echo) print(text, this.color)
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

function formatLocalTime(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

type TagKind = 'engine' | 'electron' | 'scope'

const TAG_COLOR: Record<TagKind, string> = {
  engine: CYAN,
  electron: MAGENTA,
  scope: BRIGHT_BLUE,
}

function splitScopes(body: string): { tag: string; kind: TagKind; message: string } {
  const match = LEADING_SCOPES.exec(body)
  if (!match?.[1] || match[2] === undefined) return { tag: '[engine]', kind: 'engine', message: body }
  const scopes = [...match[1].matchAll(/\[([^\]\r\n]+)\]/g)].map((m) => m[1] ?? '')
  const kind: TagKind = scopes.length === 1 && scopes[0] === 'electron' ? 'electron' : 'scope'
  return { tag: `[${scopes.join('/')}]`, kind, message: match[2] }
}

function highlightUrls(message: string) {
  return message.replace(URL_PATTERN, (url) => `${CYAN}${url}${RESET}`)
}

function formatLine(text: string, color: boolean) {
  const match = LEVELLED_LINE.exec(text)
  if (!match?.[1] || !match[2] || match[3] === undefined) return `[engine] ${text}`
  const iso = match[1]
  const level = match[2] as Level
  const body = match[3]
  const time = formatLocalTime(iso)
  const badge = LEVEL_BADGE[level]
  const { tag, kind, message } = splitScopes(body)
  const pad = ' '.repeat(Math.max(0, TAG_WIDTH - tag.length))

  if (!color) return `${time} ${badge.label} ${tag}${pad} ${message}`

  const styledTime = `${DIM}${time}${RESET}`
  const styledBadge = `${badge.color}${badge.label}${RESET}`
  const styledTag = `${TAG_COLOR[kind]}${tag}${RESET}${pad}`
  const messageColor = MESSAGE_COLOR[level]
  const styledMessage = messageColor ? `${messageColor}${message}${RESET}` : highlightUrls(message)
  return `${styledTime} ${styledBadge} ${styledTag} ${styledMessage}`
}

function print(text: string, color: boolean) {
  process.stdout.write(`${formatLine(text, color)}\n`)
}
