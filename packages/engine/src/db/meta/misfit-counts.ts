import type { Database as Sqlite } from 'bun:sqlite'

export interface ColumnMisfits {
  column: string
  misfitRows: number
}

export interface TableColumn {
  table: string
  column: string
}

export interface TableColumnMisfits extends TableColumn {
  misfitRows: number
}

const tablesOfSchema = (schema: string): [from: string, below: string] => [`${schema}.`, `${schema}/`]

function requireTransaction(db: Sqlite) {
  if (db.inTransaction) return
  throw new Error(
    "Misfit counts can't change outside a transaction: update them inside the transaction that records or forgets the table or deletes the source.",
  )
}

function replaceMisfits(db: Sqlite, table: string, columns: readonly ColumnMisfits[]) {
  db.query('delete from misfit_counts where table_name = ?').run(table)
  const insert = db.query<unknown, [string, string, number]>(
    'insert into misfit_counts (table_name, column_name, misfit_rows) values (?, ?, ?)',
  )
  for (const { column, misfitRows } of columns) {
    if (misfitRows > 0) insert.run(table, column, misfitRows)
  }
}

export function recordMisfits(db: Sqlite, table: string, columns: readonly ColumnMisfits[]) {
  requireTransaction(db)
  replaceMisfits(db, table, columns)
  db.query('insert or ignore into misfit_counted_tables (table_name) values (?)').run(table)
}

export function forgetTableMisfits(db: Sqlite, table: string) {
  requireTransaction(db)
  db.query('delete from misfit_counts where table_name = ?').run(table)
  db.query('delete from misfit_counted_tables where table_name = ?').run(table)
}

export function forgetSchemaMisfits(db: Sqlite, schema: string) {
  requireTransaction(db)
  const [from, below] = tablesOfSchema(schema)
  for (const stored of ['misfit_counts', 'misfit_counted_tables']) {
    db.query(`delete from ${stored} where table_name >= ? and table_name < ?`).run(from, below)
  }
}

export class MisfitCounts {
  constructor(private readonly db: Sqlite) {}

  uncounted(): string[] {
    return this.db
      .query<{ name: string }, []>(
        `select name from table_revisions
         where name not in (select table_name from misfit_counted_tables) order by name`,
      )
      .all()
      .map((row) => row.name)
  }

  recordUncounted(table: string, columns: readonly ColumnMisfits[]): void {
    this.db.transaction(() => {
      const marked = this.db
        .query('insert or ignore into misfit_counted_tables (table_name) values (?)')
        .run(table)
      if (marked.changes > 0) replaceMisfits(this.db, table, columns)
    })()
  }

  tablesIn(schema: string): string[] {
    const [from, below] = tablesOfSchema(schema)
    return this.db
      .query<{ table_name: string }, [string, string]>(
        'select distinct table_name from misfit_counts where table_name >= ? and table_name < ? order by table_name',
      )
      .all(from, below)
      .map((row) => row.table_name)
  }

  forgetCounts(table: string): void {
    this.db.query('delete from misfit_counts where table_name = ?').run(table)
  }

  of(columns: readonly TableColumn[]): TableColumnMisfits[] {
    if (columns.length === 0) return []
    const tables = [...new Set(columns.map((entry) => entry.table))]
    const placeholders = tables.map(() => '?').join(', ')
    const stmt = this.db.prepare<{ table_name: string; column_name: string; misfit_rows: number }, string[]>(
      `select table_name, column_name, misfit_rows from misfit_counts where table_name in (${placeholders})`,
    )
    let rows: { table_name: string; column_name: string; misfit_rows: number }[]
    try {
      rows = stmt.all(...tables)
    } finally {
      stmt.finalize()
    }
    if (rows.length === 0) return []
    const byTable = new Map<string, Map<string, number>>()
    for (const row of rows) {
      let cols = byTable.get(row.table_name)
      if (!cols) {
        cols = new Map()
        byTable.set(row.table_name, cols)
      }
      cols.set(row.column_name, row.misfit_rows)
    }
    const found = new Map<string, TableColumnMisfits>()
    for (const { table, column } of columns) {
      const misfitRows = byTable.get(table)?.get(column)
      if (misfitRows === undefined) continue
      const key = `${table}\0${column}`
      if (!found.has(key)) found.set(key, { table, column, misfitRows })
    }
    return [...found.values()]
  }
}
