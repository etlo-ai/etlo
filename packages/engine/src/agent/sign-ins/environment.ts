const PASSED_ON = [
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'TMPDIR',
  'LANG',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'USERPROFILE',
  'USERNAME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'PROGRAMFILES',
  'TEMP',
  'TMP',
  'PATHEXT',
  'COMSPEC',
]

const PROXIES = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']

const PROXY_EXCEPTIONS = ['NO_PROXY', 'no_proxy']

const LOOPBACK = ['localhost', '127.0.0.1', '::1']

export function cliEnvironment(
  engine: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
) {
  const names = new Names(platform)
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(engine)) {
    if (value !== undefined && (names.passedOn(name) || name.startsWith('LC_'))) env[name] = value
  }
  const proxied = PROXIES.some((proxy) => names.find(env, proxy) !== undefined)
  if (proxied) keepLoopbackOffProxy(env, names)
  return env
}

function keepLoopbackOffProxy(env: Record<string, string>, names: Names) {
  for (const list of PROXY_EXCEPTIONS) {
    const name = names.find(env, list) ?? list
    const entries = (env[name] ?? '').split(',').filter(Boolean)
    const missing = LOOPBACK.filter((host) => !entries.includes(host))
    env[name] = [...entries, ...missing].join(',')
  }
}

class Names {
  private readonly anyCase: boolean
  private readonly allowed: Set<string>

  constructor(platform: NodeJS.Platform) {
    this.anyCase = platform === 'win32'
    this.allowed = new Set(PASSED_ON.map((name) => this.key(name)))
  }

  passedOn(name: string) {
    return this.allowed.has(this.key(name))
  }

  find(env: Record<string, string>, name: string) {
    return Object.keys(env).find((candidate) => this.key(candidate) === this.key(name))
  }

  private key(name: string) {
    return this.anyCase ? name.toUpperCase() : name
  }
}
