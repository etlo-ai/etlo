export type Level = 'debug' | 'info' | 'warn' | 'error'

const LEVELS: readonly Level[] = ['debug', 'info', 'warn', 'error']

const isLevel = (value: string): value is Level => (LEVELS as readonly string[]).includes(value)

export interface Logger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  scoped(scope: string): Logger
}

export type LogSink = (level: Level, message: string) => void

export interface LoggerOptions {
  level?: Level
  write?: (line: string) => void
  now?: () => Date
  pretty?: boolean
}

const LEADING_SCOPES = /^((?:\[[^\]\r\n]+\] )+)([\s\S]*)$/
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

type TagKind = 'engine' | 'electron' | 'scope'

const TAG_COLOR: Record<TagKind, string> = {
  engine: CYAN,
  electron: MAGENTA,
  scope: BRIGHT_BLUE,
}

function formatClock(date: Date) {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function splitScopes(body: string): { tag: string; kind: TagKind; message: string } {
  const match = LEADING_SCOPES.exec(body)
  if (!match?.[1] || match[2] === undefined) return { tag: '[engine]', kind: 'engine', message: body }
  const scopes = [...match[1].matchAll(/\[([^\]\r\n]+)\]/g)].map((m) => m[1] ?? '')
  const kind: TagKind = scopes.length === 1 && scopes[0] === 'electron' ? 'electron' : 'scope'
  return { tag: `[${scopes.join('/')}]`, kind, message: match[2] }
}

function formatPretty(date: Date, level: Level, rawMessage: string) {
  const time = `${DIM}${formatClock(date)}${RESET}`
  const badge = LEVEL_BADGE[level]
  const styledBadge = `${badge.color}${badge.label}${RESET}`
  const { tag, kind, message } = splitScopes(rawMessage)
  const pad = ' '.repeat(Math.max(0, TAG_WIDTH - tag.length))
  const styledTag = `${TAG_COLOR[kind]}${tag}${RESET}${pad}`
  const messageColor = MESSAGE_COLOR[level]
  const styledMessage = messageColor
    ? `${messageColor}${message}${RESET}`
    : message.replace(URL_PATTERN, (url) => `${CYAN}${url}${RESET}`)
  return `${time} ${styledBadge} ${styledTag} ${styledMessage}\n`
}

export function loggerFor(sink: LogSink): Logger {
  return {
    debug: (message) => sink('debug', message),
    info: (message) => sink('info', message),
    warn: (message) => sink('warn', message),
    error: (message) => sink('error', message),
    scoped: (scope) => loggerFor((level, message) => sink(level, `[${scope}] ${message}`)),
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const minimum = LEVELS.indexOf(options.level ?? 'info')
  const write = options.write ?? ((line: string) => process.stderr.write(line))
  const now = options.now ?? (() => new Date())
  const pretty = options.pretty ?? false
  return loggerFor((level, message) => {
    if (LEVELS.indexOf(level) < minimum) return
    const at = now()
    write(pretty ? formatPretty(at, level, message) : `${at.toISOString()} ${level} ${message}\n`)
  })
}

export function parseLevel(value: string | undefined): Level {
  if (!value) return 'info'
  const level = value.trim().toLowerCase()
  if (isLevel(level)) return level
  throw new Error(
    `ETLO_LOG_LEVEL is "${value}"; set it to one of ${LEVELS.join(', ')} (default info) or unset it.`,
  )
}

export function loggerFromEnv(): Logger {
  return createLogger({
    level: parseLevel(process.env.ETLO_LOG_LEVEL),
    pretty: Boolean(process.stderr.isTTY) && !process.env.NO_COLOR,
  })
}
