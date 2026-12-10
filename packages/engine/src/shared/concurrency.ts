export const DASHBOARD_QUERY_CONCURRENCY = 4

export async function mapBounded<T, U>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<U>,
): Promise<U[]> {
  if (items.length === 0) return []
  const entries = items.entries()
  const results = Array.from<U>({ length: items.length })
  const runWorker = async () => {
    for (const [index, item] of entries) {
      results[index] = await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runWorker))
  return results
}
