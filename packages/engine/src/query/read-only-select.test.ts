import { describe, expect, test } from 'bun:test'
import { DuckDB } from '../db/duckdb.ts'
import { readOnlySelect } from './read-only-select.ts'

describe('readOnlySelect', () => {
  test('refuses write_* functions, scalar duckdb_*/pragma_* functions, and qualified function calls', async () => {
    const db = await DuckDB.open(':memory:')
    try {
      const check = async (sql: string) => readOnlySelect(await db.parseSqlAst(sql), ['demo.deal'])

      const writeLog = await check("select write_log('test')")
      expect(writeLog).toEqual({
        kind: 'refused',
        reason: expect.stringContaining('write_log()'),
      })

      const scalarDuckdb = await check('select duckdb_version() as v')
      expect(scalarDuckdb).toEqual({
        kind: 'refused',
        reason: expect.stringContaining('duckdb_version()'),
      })

      const scalarPragma = await check('select pragma_version() as v')
      expect(scalarPragma).toEqual({
        kind: 'refused',
        reason: expect.stringContaining('pragma_version()'),
      })

      const qualifiedRepeat = await check("select system.main.repeat('a', 10) as s")
      expect(qualifiedRepeat).toEqual({
        kind: 'refused',
        reason: expect.stringContaining('qualified function system.main.repeat()'),
      })

      const qualifiedTableFn = await check('select * from system.main.range(3)')
      expect(qualifiedTableFn).toEqual({
        kind: 'refused',
        reason: expect.stringContaining('qualified function system.main.range()'),
      })

      const allowed = await check("select repeat('a', 10) as s, count(*) as n from demo.deal")
      expect(allowed).toEqual({ kind: 'allowed', tables: ['demo.deal'] })
    } finally {
      await db.close()
    }
  })
})
