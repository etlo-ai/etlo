import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MAC_CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
]

const LINUX_CHROME_PATHS = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']

export function findChromeBinary(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.ETLO_PROOF_CHROME
  if (override) {
    if (!existsSync(override)) {
      throw new Error(
        `ETLO_PROOF_CHROME points to a missing binary: ${override}. Unset ETLO_PROOF_CHROME or set it to an installed Chrome or Chromium binary.`,
      )
    }
    return override
  }
  const candidates = platform === 'darwin' ? MAC_CHROME_PATHS : LINUX_CHROME_PATHS
  const found = candidates.find((candidate) => existsSync(candidate))
  if (found) return found
  throw new Error(
    `Could not find Chrome or Chromium (checked ${candidates.join(', ')}). Set ETLO_PROOF_CHROME to a browser binary.`,
  )
}

export async function waitForStreamMarker(
  stream: ReadableStream<Uint8Array>,
  marker: string,
  timeoutMs: number,
  label: string,
): Promise<string> {
  const decoder = new TextDecoder()
  let seen = ''
  const reader = stream.getReader()
  const deadline = performance.now() + timeoutMs
  try {
    while (performance.now() < deadline) {
      const remaining = Math.max(1, deadline - performance.now())
      const next = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true; timedOut: true }>((resolve) => {
          const timer = setTimeout(() => resolve({ value: undefined, done: true, timedOut: true }), remaining)
          timer.unref()
        }),
      ])
      if ('timedOut' in next) {
        throw new Error(
          `${label} did not print "${marker}" within ${timeoutMs}ms.\nOutput:\n${seen.slice(-1_200)}`,
        )
      }
      if (next.done) {
        throw new Error(`${label} exited before printing "${marker}".\nOutput:\n${seen.slice(-1_200)}`)
      }
      seen = (seen + decoder.decode(next.value, { stream: true })).slice(-8_192)
      const index = seen.indexOf(marker)
      if (index === -1) continue
      const lineEnd = seen.indexOf('\n', index)
      if (lineEnd !== -1) return seen.slice(index + marker.length, lineEnd).trim()
    }
    throw new Error(`${label} did not print "${marker}" within ${timeoutMs}ms.`)
  } finally {
    reader.releaseLock()
  }
}

export interface LaunchedChrome {
  wsUrl: string
  pid: number
  close: () => Promise<void>
}

export async function launchChromeProcess(binary = findChromeBinary()): Promise<LaunchedChrome> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'etlo-proof-chrome-'))
  const proc = Bun.spawn(
    [
      binary,
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--window-size=1600,1000',
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  try {
    const wsUrl = await waitForStreamMarker(proc.stderr, 'DevTools listening on ', 15_000, 'Headless Chrome')
    return {
      wsUrl,
      pid: proc.pid,
      close: async () => {
        proc.kill()
        await proc.exited
        await rm(userDataDir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    proc.kill()
    await rm(userDataDir, { recursive: true, force: true })
    throw error
  }
}
