import type { Database } from 'bun:sqlite'
import betterAuth1_7_12 from './migrations/0001-better-auth-1.7.12.sql' with { type: 'text' }

interface Migration {
  name: string
  sql: string
}

const MIGRATIONS: Migration[] = [{ name: '0001-better-auth-1.7.12', sql: betterAuth1_7_12 }]

export function migrateAuthDatabase(db: Database) {
  db.exec('create table if not exists auth_migrations (name text primary key, applied_at text not null)')
  const done = new Set(
    db
      .query<{ name: string }, []>('select name from auth_migrations')
      .all()
      .map((row) => row.name),
  )
  const applied: string[] = []
  for (const migration of MIGRATIONS) {
    if (done.has(migration.name)) continue
    db.transaction(() => {
      db.exec(migration.sql)
      db.query('insert into auth_migrations (name, applied_at) values (?, ?)').run(
        migration.name,
        new Date().toISOString(),
      )
    })()
    applied.push(migration.name)
  }
  return applied
}
