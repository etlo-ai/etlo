import { OUTPUT_AFTER_EXIT_MS, readUntilExited } from './child-output'
import { commandWithPriority } from './test-slots'

export interface ScriptRun {
  script: string
  exitCode: number
  output: string
}

export async function runScript(script: string, cwd: string): Promise<ScriptRun> {
  const run = Bun.spawn(commandWithPriority([process.execPath, 'run', '--silent', script]), {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output: string[] = []
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    await readUntilExited(stream, { exited: run.exited, afterExitMs: OUTPUT_AFTER_EXIT_MS }, (chunk) =>
      output.push(decoder.decode(chunk, { stream: true })),
    )
    output.push(decoder.decode())
  }
  const [exitCode] = await Promise.all([run.exited, collect(run.stdout), collect(run.stderr)])
  return { script, exitCode, output: output.join('') }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

export function report(runs: ScriptRun[], elapsedMs: number): string {
  const failed = runs.filter((run) => run.exitCode !== 0)
  const passed = runs.filter((run) => run.exitCode === 0).map((run) => run.script)
  if (failed.length === 0) return `Passed: ${passed.join(', ')} (${seconds(elapsedMs)})`
  const outputs = failed.map(
    (run) => `${run.script} failed (exit code ${run.exitCode}):\n${run.output.trimEnd()}\n`,
  )
  const tally = `Failed: ${failed.map((run) => run.script).join(', ')}.`
  return [...outputs, passed.length > 0 ? `${tally} Passed: ${passed.join(', ')}.` : tally].join('\n')
}

if (import.meta.main) {
  const scripts = process.argv.slice(2)
  if (scripts.length === 0) {
    throw new Error('Name the package scripts to run: bun scripts/run-quietly.ts <script> [script...]')
  }
  const startedMs = performance.now()
  const runs = await Promise.all(scripts.map((script) => runScript(script, process.cwd())))
  const text = report(runs, performance.now() - startedMs)
  if (runs.some((run) => run.exitCode !== 0)) {
    console.error(text)
    process.exit(1)
  }
  console.log(text)
}
