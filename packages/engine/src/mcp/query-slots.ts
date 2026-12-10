export const QUERIES_PER_ACCESS_TOKEN = 2

export class QueryCapReached extends Error {
  constructor(cap: number) {
    super(
      `This access token already has ${cap} queries running (run_query and query_widget count together). Retry once one of them has answered.`,
    )
  }
}

export class QuerySlots {
  private readonly running = new Map<string, number>()

  constructor(private readonly perAccessToken: number) {}

  async run<T>(accessTokenId: string, work: () => Promise<T>): Promise<T> {
    const taken = this.running.get(accessTokenId) ?? 0
    if (taken >= this.perAccessToken) throw new QueryCapReached(this.perAccessToken)
    this.running.set(accessTokenId, taken + 1)
    try {
      return await work()
    } finally {
      const left = (this.running.get(accessTokenId) ?? 1) - 1
      if (left === 0) this.running.delete(accessTokenId)
      else this.running.set(accessTokenId, left)
    }
  }
}
