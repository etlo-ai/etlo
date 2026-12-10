import { z } from 'zod'
import type { MetricDef } from './metrics.ts'

export interface Reader {
  kind: 'model' | 'metric' | 'dashboard'
  id: string
}

export const readerSchema = z.object({
  kind: z.enum(['model', 'metric', 'dashboard']),
  id: z.string(),
}) satisfies z.ZodType<Reader>

export const readerKey = (reader: Reader) => `${reader.kind} ${reader.id}`

const describeReaders = (readers: Reader[]) => readers.map(readerKey).join(', ')

export class UnconfirmedReaders extends Error {
  constructor(
    what: string,
    readonly readers: Reader[],
    confirmed: boolean,
  ) {
    super(UnconfirmedReaders.describe(what, readers, confirmed))
    this.name = 'UnconfirmedReaders'
  }

  private static describe(what: string, readers: Reader[], confirmed: boolean) {
    const list = describeReaders(readers)
    if (!confirmed) return `Change or delete what reads ${what} first: ${list}.`
    const changed = `What reads ${what} changed since you looked`
    if (readers.length === 0) return `${changed}: there are no readers now. Delete again to remove it.`
    return `${changed}; they are now read by ${list}. Check these, then delete again or change them first.`
  }
}

export interface Readers {
  of(tables: string[]): Promise<Reader[]>
  ofMetric(metricId: string): Promise<Reader[]>
  ofAllMetrics(
    metricIds: readonly string[],
    preloadedMetrics?: readonly MetricDef[],
  ): Promise<Record<string, Reader[]>>
  requireConfirmedMetric(metricId: string, confirmed: Reader[] | undefined): Promise<void>
  requireConfirmed(what: string, tables: string[], confirmed: Reader[] | undefined): Promise<void>
}
