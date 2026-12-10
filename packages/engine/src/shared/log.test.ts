import { expect, test } from 'bun:test'
import { createLogger, loggerFor, parseLevel, type Level } from './log.ts'

const fixed = () => new Date('2026-10-24T10:00:00.000Z')

function capture(level?: Level) {
  const lines: string[] = []
  const log = createLogger({ level, now: fixed, write: (line) => lines.push(line) })
  return { log, lines }
}

test('a line is the UTC timestamp, the level and the message, newline-terminated', () => {
  const { log, lines } = capture()
  log.info('sync succeeded: 1,204 records read')
  expect(lines).toEqual(['2026-10-24T10:00:00.000Z info sync succeeded: 1,204 records read\n'])
})

test('only the first line of a multi-line message carries the header', () => {
  const { log, lines } = capture()
  log.error('model broke:\n  at line 3')
  expect(lines).toEqual(['2026-10-24T10:00:00.000Z error model broke:\n  at line 3\n'])
})

test('lines below the minimum level are dropped; info is the default', () => {
  const { log, lines } = capture()
  log.debug('GET https://api.example.com/items 200 12 ms')
  log.info('kept')
  log.warn('kept too')
  expect(lines.map((line) => line.split(' ')[1])).toEqual(['info', 'warn'])

  const quiet = capture('error')
  quiet.log.warn('dropped')
  quiet.log.error('kept')
  expect(quiet.lines).toHaveLength(1)

  const verbose = capture('debug')
  verbose.log.debug('kept')
  expect(verbose.lines).toHaveLength(1)
})

test('a scoped logger prefixes the message and keeps the level; scopes nest', () => {
  const { log, lines } = capture()
  const github = log.scoped('github')
  github.warn('HTTP 503, retrying in 1 s')
  github.scoped('issues').info('read 10 pages')
  expect(lines).toEqual([
    '2026-10-24T10:00:00.000Z warn [github] HTTP 503, retrying in 1 s\n',
    '2026-10-24T10:00:00.000Z info [github] [issues] read 10 pages\n',
  ])
})

test('loggerFor hands the sink the level and the message, unformatted', () => {
  const seen: [Level, string][] = []
  const log = loggerFor((level, message) => seen.push([level, message]))
  log.scoped('crm').error('failed')
  expect(seen).toEqual([['error', '[crm] failed']])
})

test('pretty mode formats local time, level badges, scopes and URLs with ANSI styles', () => {
  const lines: string[] = []
  const log = createLogger({ level: 'debug', now: fixed, pretty: true, write: (line) => lines.push(line) })
  log.info('engine listening on http://127.0.0.1:4317')
  log.scoped('github').scoped('issues').warn('HTTP 429, retrying in 2 s')
  log.scoped('postgres').error('sync failed')

  expect(lines[0]).toContain('\x1b[1;32mINFO \x1b[0m')
  expect(lines[0]).toContain('\x1b[36m[engine]\x1b[0m')
  expect(lines[0]).toContain('\x1b[36mhttp://127.0.0.1:4317\x1b[0m')
  expect(lines[1]).toContain('\x1b[1;33mWARN \x1b[0m')
  expect(lines[1]).toContain('\x1b[94m[github/issues]\x1b[0m')
  expect(lines[1]).toContain('\x1b[33mHTTP 429, retrying in 2 s\x1b[0m')
  expect(lines[2]).toContain('\x1b[1;31mERROR\x1b[0m')
  expect(lines[2]).toContain('\x1b[94m[postgres]\x1b[0m')
  expect(lines[2]).toContain('\x1b[31msync failed\x1b[0m')
})

test('ETLO_LOG_LEVEL parses the four levels, defaults to info and rejects anything else, so a typo never hides the debug lines asked for', () => {
  expect(parseLevel('debug')).toBe('debug')
  expect(parseLevel(' WARN ')).toBe('warn')
  expect(parseLevel(undefined)).toBe('info')
  expect(parseLevel('')).toBe('info')
  expect(() => parseLevel('verbose')).toThrow(
    'ETLO_LOG_LEVEL is "verbose"; set it to one of debug, info, warn, error (default info) or unset it.',
  )
})
