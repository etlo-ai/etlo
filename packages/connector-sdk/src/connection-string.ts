export type ConnectionStringFormat = 'postgres'

export type ConnectionFieldKey = 'host' | 'port' | 'database' | 'user' | 'password'

const SSL_MODES = ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'] as const

export type SslMode = (typeof SSL_MODES)[number]

export type ParsedConnectionString =
  | {
      status: 'parsed'
      fields: Partial<Record<ConnectionFieldKey, string>>
      sslmode: SslMode | 'unset'
      ignored: string[]
    }
  | { status: 'refused'; message: string }

const FIELD_OF_PARAMETER: Record<string, ConnectionFieldKey> = {
  host: 'host',
  port: 'port',
  dbname: 'database',
  user: 'user',
  password: 'password',
}

const NAMES_A_FILE = new Set([
  'sslcert',
  'sslkey',
  'sslrootcert',
  'sslcrl',
  'sslcrldir',
  'sslkeylogfile',
  'passfile',
  'service',
  'servicefile',
])

const SET_BY_ETLO = new Set([
  'application_name',
  'fallback_application_name',
  'connect_timeout',
  'options',
  'client_encoding',
  'keepalives',
  'keepalives_idle',
  'keepalives_interval',
  'keepalives_count',
  'tcp_user_timeout',
  'target_session_attrs',
  'load_balance_hosts',
  'channel_binding',
  'require_auth',
  'gssencmode',
  'gsslib',
  'gssdelegation',
  'krbsrvname',
  'requirepeer',
  'sslnegotiation',
  'sslcompression',
  'sslsni',
  'sslpassword',
  'sslcertmode',
  'ssl_min_protocol_version',
  'ssl_max_protocol_version',
  'min_protocol_version',
  'max_protocol_version',
])

const URI_SCHEME = /^postgres(?:ql)?:\/\//i

const NOT_ONE =
  "isn't a connection string Etlo reads: paste a postgres:// or postgresql:// URI, or key=value pairs"

class Refused extends Error {}

export function parseConnectionString(text: string, _format: ConnectionStringFormat): ParsedConnectionString {
  const trimmed = text.trim()
  try {
    const parameters = URI_SCHEME.test(trimmed) ? uriParameters(trimmed) : keyValueParameters(trimmed)
    return settingsOf(parameters)
  } catch (error) {
    if (error instanceof Refused) return { status: 'refused', message: error.message }
    throw error
  }
}

function settingsOf(parameters: [string, string][]): ParsedConnectionString {
  const fields: Partial<Record<ConnectionFieldKey, string>> = {}
  const ignored: string[] = []
  let sslmode: SslMode | 'unset' = 'unset'
  for (const [name, value] of parameters) {
    const field = FIELD_OF_PARAMETER[name]
    if (field) {
      if (value !== '') fields[field] = checked(field, value)
    } else if (name === 'sslmode') {
      sslmode = sslModeOf(value)
    } else if (NAMES_A_FILE.has(name)) {
      throw new Refused(
        `${name} names a file on this machine, which Etlo doesn't read from a connection string: remove it and paste again`,
      )
    } else if (name === 'hostaddr') {
      throw new Refused(
        'hostaddr gives an address to use instead of the host: put that address in host instead',
      )
    } else if (SET_BY_ETLO.has(name)) {
      if (!ignored.includes(name)) ignored.push(name)
    } else {
      throw new Refused(`The connection string has a parameter Postgres doesn't know, "${name}": remove it`)
    }
  }
  return { status: 'parsed', fields, sslmode, ignored }
}

function checked(field: ConnectionFieldKey, value: string) {
  if (field === 'host') return checkedHost(value)
  if (field === 'port') return checkedPort(value)
  return value
}

function checkedHost(host: string) {
  if (host.includes(',')) {
    throw new Refused(
      'The connection string lists more than one host: Etlo connects to one host, so give one',
    )
  }
  if (host.startsWith('/') || host.startsWith('@')) {
    throw new Refused(`${host} is a socket path, which names a file: give the server's host name or address`)
  }
  return host
}

function checkedPort(port: string) {
  const number = Number(port)
  if (!/^\d+$/.test(port) || number < 1 || number > 65_535) {
    throw new Refused(`${port} isn't a port number (1 to 65535)`)
  }
  return port
}

function sslModeOf(value: string): SslMode {
  const mode = SSL_MODES.find((known) => known === value)
  if (mode) return mode
  throw new Refused(`sslmode "${value}" isn't one Postgres has (${SSL_MODES.join(', ')})`)
}

function decoded(part: string) {
  try {
    return decodeURIComponent(part)
  } catch {
    throw new Refused(
      'The connection string has broken percent-encoding (a % not followed by two hex digits)',
    )
  }
}

function uriParameters(uri: string): [string, string][] {
  const rest = uri.replace(URI_SCHEME, '')
  const queryAt = rest.indexOf('?')
  const beforeQuery = queryAt === -1 ? rest : rest.slice(0, queryAt)
  const query = queryAt === -1 ? '' : rest.slice(queryAt + 1)
  const pathAt = beforeQuery.indexOf('/')
  const authority = pathAt === -1 ? beforeQuery : beforeQuery.slice(0, pathAt)
  const path = pathAt === -1 ? '' : beforeQuery.slice(pathAt + 1)
  const userAt = authority.lastIndexOf('@')
  const userInfo = userAt === -1 ? '' : authority.slice(0, userAt)
  const hostPort = authority.slice(userAt + 1)
  return [
    ...userParameters(userInfo),
    ...hostParameters(hostPort),
    ...(path === '' ? [] : [['dbname', decoded(path)] as [string, string]]),
    ...queryParameters(query),
  ]
}

function userParameters(userInfo: string): [string, string][] {
  if (userInfo === '') return []
  const colon = userInfo.indexOf(':')
  if (colon === -1) return [['user', decoded(userInfo)]]
  return [
    ['user', decoded(userInfo.slice(0, colon))],
    ['password', decoded(userInfo.slice(colon + 1))],
  ]
}

function hostParameters(hostPort: string): [string, string][] {
  if (hostPort === '') return []
  if (hostPort.includes(',')) checkedHost(hostPort)
  const bracketed = /^\[([^\]]*)\](?::(.*))?$/.exec(hostPort)
  if (bracketed) {
    const [, host = '', port] = bracketed
    return [['host', decoded(host)], ...(port === undefined ? [] : [['port', port] as [string, string]])]
  }
  const colon = hostPort.lastIndexOf(':')
  if (colon === -1) return [['host', decoded(hostPort)]]
  return [
    ['host', decoded(hostPort.slice(0, colon))],
    ['port', hostPort.slice(colon + 1)],
  ]
}

function queryParameters(query: string): [string, string][] {
  if (query === '') return []
  return query.split('&').map((pair) => {
    const equals = pair.indexOf('=')
    if (equals === -1) return [decoded(pair), '']
    return [decoded(pair.slice(0, equals)), decoded(pair.slice(equals + 1))]
  })
}

function keyValueParameters(text: string): [string, string][] {
  const parameters: [string, string][] = []
  let at = 0
  const skipSpace = () => {
    while (at < text.length && /\s/.test(text.charAt(at))) at++
  }
  skipSpace()
  if (at === text.length) throw new Refused(`An empty text ${NOT_ONE}`)
  while (at < text.length) {
    const key = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(at))?.[0]
    if (!key) throw new Refused(`This ${NOT_ONE}`)
    at += key.length
    skipSpace()
    if (text[at] !== '=') throw new Refused(`This ${NOT_ONE}`)
    at++
    skipSpace()
    const [value, end] = text[at] === "'" ? quotedValue(text, at + 1, key) : plainValue(text, at)
    parameters.push([key, value])
    at = end
    skipSpace()
  }
  return parameters
}

function quotedValue(text: string, start: number, key: string): [string, number] {
  let value = ''
  for (let at = start; at < text.length; at++) {
    const char = text.charAt(at)
    if (char === "'") return [value, at + 1]
    if (char === '\\' && at + 1 < text.length) {
      at++
      value += text[at]
    } else {
      value += char
    }
  }
  throw new Refused(`The value of ${key} opens a quote it never closes: close it with '`)
}

function plainValue(text: string, start: number): [string, number] {
  let value = ''
  let at = start
  while (at < text.length && !/\s/.test(text.charAt(at))) {
    if (text[at] === '\\' && at + 1 < text.length) at++
    value += text[at]
    at++
  }
  return [value, at]
}
