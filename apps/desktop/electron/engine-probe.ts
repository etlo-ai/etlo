interface ProbedVersion {
  version: string
  auth: 'token' | 'session'
  setup: boolean
}

const PROBE_TIMEOUT_MS = 5_000

function versionDocument(value: unknown): value is ProbedVersion {
  if (typeof value !== 'object' || value === null) return false
  const { version, auth, setup } = value as Record<string, unknown>
  return typeof version === 'string' && (auth === 'token' || auth === 'session') && typeof setup === 'boolean'
}

export async function probeEngine(url: string) {
  let response: Response
  try {
    response = await fetch(`${url}/api/version`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Could not reach ${url} (${reason}). Check the address, that the host's engine is running and, on a tailnet, that Tailscale is connected on both machines.`,
      { cause: error },
    )
  }
  const notEngine = `${url} is not a Etlo engine (GET /api/version answered ${response.status}).`
  if (!response.ok) throw new Error(notEngine)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new Error(notEngine)
  }
  if (!versionDocument(body)) throw new Error(notEngine)
  return body
}

export async function probeRemoteEngine(url: string) {
  const version = await probeEngine(url)
  if (version.auth !== 'session') {
    throw new Error(
      `This engine has no accounts enabled; the host must turn on sharing (Settings > Sharing) before others can sign in.`,
    )
  }
  if (version.setup) {
    throw new Error(
      `This engine has no owner account yet; the host must finish setting up sharing (Settings > Sharing) before others can sign in.`,
    )
  }
  return version
}
