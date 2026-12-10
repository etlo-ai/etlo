import type { ResponseShape } from '@etlo/connector-sdk'
import type { Database as Sqlite } from 'bun:sqlite'

const now = () => new Date().toISOString()

export class ResponseShapesStore {
  constructor(private readonly db: Sqlite) {}

  save(connector: string, shapes: Map<string, ResponseShape>): void {
    this.db.transaction(() => {
      const insert = this.db.query(
        `insert into response_shapes (connector, stream, shape, tested_at) values (?, ?, ?, ?)
         on conflict (connector, stream) do update set shape = excluded.shape, tested_at = excluded.tested_at`,
      )
      for (const [stream, shape] of shapes) {
        insert.run(connector, stream, JSON.stringify(shape), now())
      }
    })()
  }

  get(connector: string): Map<string, ResponseShape> {
    const rows = this.db
      .query<{ stream: string; shape: string }, [string]>(
        'select stream, shape from response_shapes where connector = ?',
      )
      .all(connector)
    return new Map(rows.map((row) => [row.stream, JSON.parse(row.shape) as ResponseShape]))
  }
}
