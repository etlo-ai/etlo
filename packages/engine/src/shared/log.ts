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
  return loggerFor((level, message) => {
    if (LEVELS.indexOf(level) < minimum) return
    write(`${now().toISOString()} ${level} ${message}\n`)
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
  return createLogger({ level: parseLevel(process.env.ETLO_LOG_LEVEL) })
}
