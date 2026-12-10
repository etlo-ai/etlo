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

  test('a line the engine’s logger wrote is echoed with styled time, level, scope and message, while engine.log stays plain', () => {
    const engineLines: string[] = []
    const logger = createLogger({ level: 'debug', write: (line) => engineLines.push(line.trimEnd()) })
    logger.debug('planning')
    logger.info('listening on http://127.0.0.1:62535')
    logger.scoped('github').scoped('issues').warn('slow query')
    logger.scoped('postgres').error('sync failed')
    const echoed: string[] = []
    const stdout = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      echoed.push(String(chunk))
      return true
    })
    try {
      const log = new EngineLog({ dir, echo: true, color: true })
      for (const line of engineLines) log.line(line)
      log.note('info', 'Engine ready')
      log.line('    at Object.<anonymous> (main.ts:1:1)')
    } finally {
      stdout.mockRestore()
    }

    expect(echoed[0]).toContain('\x1b[2mDEBUG\x1b[0m')
    expect(echoed[0]).toContain('\x1b[36m[engine]\x1b[0m')
    expect(echoed[1]).toContain('\x1b[1;32mINFO \x1b[0m')
    expect(echoed[1]).toContain('\x1b[36m[engine]\x1b[0m')
    expect(echoed[1]).toContain('\x1b[36mhttp://127.0.0.1:62535\x1b[0m')
    expect(echoed[2]).toContain('\x1b[1;33mWARN \x1b[0m')
    expect(echoed[2]).toContain('\x1b[94m[github/issues]\x1b[0m')
    expect(echoed[2]).toContain('\x1b[33mslow query\x1b[0m')
    expect(echoed[3]).toContain('\x1b[1;31mERROR\x1b[0m')
    expect(echoed[3]).toContain('\x1b[94m[postgres]\x1b[0m')
    expect(echoed[3]).toContain('\x1b[31msync failed\x1b[0m')
    expect(echoed[4]).toContain('\x1b[35m[electron]\x1b[0m')
    expect(echoed[4]).not.toContain('[engine]')
    expect(echoed[5]).toBe('[engine]     at Object.<anonymous> (main.ts:1:1)\n')

    const onDisk = read('engine.log')
    expect(onDisk).not.toContain('\x1b[')
    expect(onDisk).toContain(' info listening on http://127.0.0.1:62535\n')
    expect(onDisk).toContain(' info [electron] Engine ready\n')
  })

  test('echo respects color: false without ANSI escapes', () => {
    const echoed: string[] = []
    const stdout = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      echoed.push(String(chunk))
      return true
    })
    try {
      const log = new EngineLog({ dir, echo: true, color: false })
      log.line('2026-12-08T18:00:03.423Z info [electron] Engine ready')
    } finally {
      stdout.mockRestore()
    }
    expect(echoed[0]).not.toContain('\x1b[')
    expect(echoed[0]).toMatch(/^\d\d:\d\d:\d\d INFO  \[electron\] Engine ready\n$/)
  })

  test('note() writes a levelled line in the engine format', () => {
    const log = new EngineLog({ dir, echo: false })
    log.note('warn', 'Engine exited with code 1')
    const written = read('engine.log')
    expect(written).toMatch(LEVELLED_LINE)
    expect(written).toEndWith(' warn [electron] Engine exited with code 1\n')
  })
})
