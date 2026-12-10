export interface LineChanges {
  added: number
  removed: number
}

function splitDiffLines(text: string | null): string[] {
  if (text === null || text === '') return []
  const lines = text.split('\n')
  if (text.endsWith('\n')) lines.pop()
  return lines
}

function myersNextX(v: Int32Array, idx: number, k: number, d: number): number {
  const down = k === -d || (k !== d && (v[idx - 1] ?? 0) < (v[idx + 1] ?? 0))
  return down ? (v[idx + 1] ?? 0) : (v[idx - 1] ?? 0) + 1
}

function myersEditDistance(
  a: readonly string[],
  b: readonly string[],
  start: number,
  n: number,
  m: number,
): number {
  const max = n + m
  const v = new Int32Array(2 * max + 1)
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = myersNextX(v, max + k, k, d)
      let y = x - k
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x++
        y++
      }
      v[max + k] = x
      if (x >= n && y >= m) return d
    }
  }
  return max
}

export function countLineChanges(before: string | null, after: string | null): LineChanges {
  const a = splitDiffLines(before)
  const b = splitDiffLines(after)
  let start = 0
  let aEnd = a.length
  let bEnd = b.length
  while (start < aEnd && start < bEnd && a[start] === b[start]) start++
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--
    bEnd--
  }
  const n = aEnd - start
  const m = bEnd - start
  if (n === 0 || m === 0) return { added: m, removed: n }
  const d = myersEditDistance(a, b, start, n, m)
  return { added: (d + m - n) / 2, removed: (d + n - m) / 2 }
}
