import type { Duplex, DuplexOptions } from 'node:stream'
import type { Submittable } from 'pg'

declare module 'pg-copy-streams' {
  export function both(
    text: string,
    options?: DuplexOptions & { alignOnCopyDataFrame?: boolean },
  ): Duplex & Submittable
}

export { both as copyBoth } from 'pg-copy-streams'
