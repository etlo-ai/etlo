import type { Database as Sqlite } from 'bun:sqlite'

export class PartitionsStore {
  constructor(private readonly db: Sqlite) {}

  notePartition(partition: string): void {
    this.db
      .query('insert into browser_partitions (partition, forget) values (?, 0) on conflict do nothing')
      .run(partition)
  }

  markForForgetting(partition: string): void {
    this.db
      .query(
        `insert into browser_partitions (partition, forget) values (?, 1)
         on conflict (partition) do update set forget = 1`,
      )
      .run(partition)
  }

  partitionForgotten(partition: string): void {
    this.db.query('delete from browser_partitions where partition = ?').run(partition)
  }

  partitions(): { partition: string; forget: boolean }[] {
    const rows = this.db
      .query<{ partition: string; forget: number }, []>(
        'select partition, forget from browser_partitions order by partition',
      )
      .all()
    return rows.map((row) => ({ partition: row.partition, forget: row.forget === 1 }))
  }
}
