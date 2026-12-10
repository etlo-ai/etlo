export class Waiter {
  private resolve: (() => void) | null = null

  next() {
    return new Promise<void>((resolve) => {
      this.resolve = resolve
    })
  }

  wake() {
    const resolve = this.resolve
    this.resolve = null
    resolve?.()
  }
}
