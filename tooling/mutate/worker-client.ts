import { mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface WorkerReadyMessage {
  kind: 'ready'
  importTimeIds: number[]
  beforeAllIds: number[]
  tests: { idx: number; ms: number; hits: number[] }[]
}

interface WorkerBaselineError {
  kind: 'baseline-error'
  test: string
  error: string
}

interface WorkerResultMessage {
  kind: 'result'
  mutantNum: number
  killed: boolean
  killedByTest?: number
  tainted?: boolean
}

export interface MutantVerdict {
  status: 'killed' | 'survived' | 'timeout'
  killedByTest: number
}

type WorkerMessage = WorkerReadyMessage | WorkerBaselineError | WorkerResultMessage

export class BaselineTestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BaselineTestError'
  }
}

export interface PersistentWorkerOptions {
  targetFile: string
  schemataPath: string
  testFile: string
  mutantCount: number
  cwd: string
  scratchRoot: string
  workerId: string
  baseEnv: Record<string, string | undefined>
  skipBaseline?: boolean
}

const WORKER_SCRIPT_PATH = resolve(import.meta.dir, 'schemata-worker.ts')

function isWorkerMessage(value: unknown): value is WorkerMessage {
  return typeof value === 'object' && value !== null && typeof (value as { kind?: unknown }).kind === 'string'
}

export class PersistentSchemataWorker {
  private proc: Bun.Subprocess<'ignore', 'ignore', 'pipe'> | null = null
  private readonly messageQueue: WorkerMessage[] = []
  private waiter: ((msg: WorkerMessage | null) => void) | null = null
  private closed = false
  private stderrTail = ''
  private tmpDir: string

  constructor(private readonly options: PersistentWorkerOptions) {
    this.tmpDir = this.nextTmpDir()
  }

  private nextTmpDir(): string {
    return join(
      this.options.scratchRoot,
      `w-${this.options.workerId}-${Math.random().toString(36).slice(2, 7)}`,
    )
  }

  private deliverMessage(msg: WorkerMessage | null): void {
    const waiter = this.waiter
    if (waiter) {
      this.waiter = null
      waiter(msg)
      return
    }
    if (msg) this.messageQueue.push(msg)
  }

  private async readMessage(timeoutMs: number): Promise<WorkerMessage | null> {
    const queued = this.messageQueue.shift()
    if (queued) return queued
    if (this.closed) return null
    return await new Promise<WorkerMessage | null>((resolveMsg) => {
      let settled = false
      const finish = (msg: WorkerMessage | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.waiter === finish) this.waiter = null
        resolveMsg(msg)
      }
      const timer = setTimeout(() => finish(null), timeoutMs)
      this.waiter = finish
    })
  }

  private drainStderr(stream: ReadableStream<Uint8Array>): void {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          this.stderrTail = (this.stderrTail + decoder.decode(value, { stream: true })).slice(-1_024)
        }
      } catch {
        // Bun: stream closed on worker exit.
      }
    })()
  }

  async start(bootTimeoutMs = 30_000, skipBaselineOverride?: boolean): Promise<WorkerReadyMessage> {
    mkdirSync(this.tmpDir, { recursive: true })
    this.messageQueue.length = 0
    this.waiter = null
    this.closed = false
    this.stderrTail = ''
    const skipBaseline = skipBaselineOverride ?? this.options.skipBaseline ?? false
    const proc = Bun.spawn([process.execPath, WORKER_SCRIPT_PATH], {
      cwd: this.options.cwd,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
      ipc: (raw) => {
        if (isWorkerMessage(raw)) this.deliverMessage(raw)
      },
      env: {
        ...this.options.baseEnv,
        TMPDIR: this.tmpDir,
        SCHEMATA_TARGET_SUFFIX: this.options.targetFile,
        SCHEMATA_CODE_PATH: this.options.schemataPath,
        SCHEMATA_TEST_FILE: this.options.testFile,
        SCHEMATA_MUTANT_COUNT: String(this.options.mutantCount),
        ...(skipBaseline ? { SCHEMATA_SKIP_BASELINE: '1' } : {}),
      },
    })
    this.proc = proc
    this.drainStderr(proc.stderr)
    void proc.exited.then(() => {
      this.closed = true
      this.deliverMessage(null)
    })
    const message = await this.readMessage(bootTimeoutMs)
    if (message?.kind === 'ready') return message
    if (message?.kind === 'baseline-error') {
      await this.close()
      throw new BaselineTestError(
        `Unmutated baseline test(s) failed in ${this.options.testFile} (${message.test}): ${message.error}`,
      )
    }
    await this.close()
    throw new Error(
      `Schemata worker failed to start for ${this.options.testFile}: ${this.stderrTail.slice(0, 300) || 'no output'}`,
    )
  }

  private async respawnAfterTimeout(): Promise<void> {
    const proc = this.proc
    this.proc = null
    this.closed = true
    if (proc) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Bun: worker may already have exited.
      }
      await proc.exited.catch(() => undefined)
    }
    rmSync(this.tmpDir, { recursive: true, force: true })
    this.tmpDir = this.nextTmpDir()
    await this.start(10_000, true)
  }

  async runMutant(
    mutantNum: number,
    testIndices: readonly number[],
    timeoutMs: number,
  ): Promise<MutantVerdict> {
    if (!this.proc) await this.start()
    const proc = this.proc
    if (!proc) return { status: 'killed', killedByTest: -1 }
    proc.send({ kind: 'run', mutantNum, testIndices })
    const message = await this.readMessage(timeoutMs)
    if (!message) {
      await this.respawnAfterTimeout()
      return { status: 'timeout', killedByTest: -1 }
    }
    if (message.kind === 'result') {
      if (message.tainted) await this.respawnAfterTimeout()
      return {
        status: message.killed ? 'killed' : 'survived',
        killedByTest: message.killedByTest ?? -1,
      }
    }
    return { status: 'killed', killedByTest: -1 }
  }

  async close(): Promise<void> {
    const proc = this.proc
    this.proc = null
    this.closed = true
    if (proc) {
      try {
        proc.send({ kind: 'quit' })
        let closeTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          proc.exited,
          new Promise<void>((resolveWait) => {
            closeTimer = setTimeout(resolveWait, 1_000)
          }),
        ])
        if (closeTimer !== undefined) clearTimeout(closeTimer)
        proc.kill('SIGKILL')
      } catch {
        // Bun: worker may already have exited.
      }
    }
    rmSync(this.tmpDir, { recursive: true, force: true })
  }
}
