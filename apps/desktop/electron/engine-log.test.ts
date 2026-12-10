import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '../../../packages/engine/src/shared/log.ts'
import { EngineLog } from './engine-log'

const LEVELLED_LINE = /^\d{4}-\d\d-\d\dT\S+ (debug|info|warn|error) /
const MAX_BYTES = 25

let dir: string

const read = (name: string) => readFileSync(join(dir, name), 'utf8')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'engine-log-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('EngineLog', () => {
  test('lines past the limit end up in engine.log.1 and engine.log restarts with the next line', () => {
    const log = new EngineLog({ dir, echo: false, maxBytes: MAX_BYTES })
    log.line('line-1-xx')
    log.line('line-2-xx')
    log.line('line-3-xx')
    expect(existsSync(join(dir, 'engine.log.1'))).toBe(false)
    log.line('line-4-xx')
    expect(read('engine.log.1')).toBe('line-1-xx\nline-2-xx\nline-3-xx\n')
    expect(read('engine.log')).toBe('line-4-xx\n')
  })

  test('a pre-existing file over the limit rotates on the first line', () => {
    writeFileSync(join(dir, 'engine.log'), 'x'.repeat(MAX_BYTES + 5))
    const log = new EngineLog({ dir, echo: false, maxBytes: MAX_BYTES })
    log.line('fresh')
    expect(read('engine.log.1')).toBe('x'.repeat(MAX_BYTES + 5))
    expect(read('engine.log')).toBe('fresh\n')
  })

  test('a line the engine’s logger wrote is echoed in its level’s colour, and any other line as it came', () => {
    const engineLines: string[] = []
    const logger = createLogger({ level: 'debug', write: (line) => engineLines.push(line.trimEnd()) })
    logger.debug('planning')
    logger.info('listening')
    logger.warn('slow query')
    logger.error('sync failed')
    const echoed: string[] = []
    const stdout = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      echoed.push(String(chunk))
      return true
    })
    try {
      const log = new EngineLog({ dir, echo: true })
      for (const line of engineLines) log.line(line)
      log.line('    at Object.<anonymous> (main.ts:1:1)')
    } finally {
      stdout.mockRestore()
    }

    expect(echoed.slice(0, 4).every((text) => text.startsWith('\x1b['))).toBe(true)
    expect(echoed[4]).toBe('[engine]     at Object.<anonymous> (main.ts:1:1)\n')
  })

  test('note() writes a levelled line in the engine format', () => {
    const log = new EngineLog({ dir, echo: false })
    log.note('warn', 'Engine exited with code 1')
    const written = read('engine.log')
    expect(written).toMatch(LEVELLED_LINE)
    expect(written).toEndWith(' warn [electron] Engine exited with code 1\n')
  })
})
