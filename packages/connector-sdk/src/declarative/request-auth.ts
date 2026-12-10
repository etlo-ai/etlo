export type TokenAttach =
  | { type: 'bearer' }
  | { type: 'header'; name: string; prefix?: string }
  | { type: 'query'; name: string }

export type RequestWithHeaders = Omit<RequestInit, 'headers'> & { headers: Record<string, string> }

export interface AuthTarget {
  headers: Record<string, string>
  query: AuthQuery
}

export type AuthQuery = Pick<URLSearchParams, 'set'>

export function followedLinkQuery(url: URL): AuthQuery {
  return {
    set(name, value) {
      if (url.searchParams.has(name)) return
      const pair = new URLSearchParams({ [name]: value }).toString()
      url.search = url.search ? `${url.search}&${pair}` : pair
    },
  }
}

export function heldTokenQuery(url: URL): AuthQuery {
  return {
    set(name, value) {
      const pair = new URLSearchParams({ [name]: value }).toString()
      const pairs: string[] = []
      let placed = false
      for (const written of url.search.slice(1).split('&')) {
        if (written === '') continue
        if (queryPairName(written) !== name) {
          pairs.push(written)
          continue
        }
        if (!placed) pairs.push(pair)
        placed = true
      }
      if (!placed) pairs.push(pair)
      url.search = pairs.join('&')
    },
  }
}

function queryPairName(pair: string) {
  const [name] = new URLSearchParams(pair).keys()
  return name
}

export function attachToken(attach: TokenAttach, token: string, target: AuthTarget) {
  if (attach.type === 'bearer') setHeader(target.headers, 'authorization', `Bearer ${token}`)
  if (attach.type === 'header') setHeader(target.headers, attach.name, `${attach.prefix ?? ''}${token}`)
  if (attach.type === 'query') target.query.set(attach.name, token)
}

export function setHeader(headers: Record<string, string>, name: string, value: string) {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key]
  }
  headers[name] = value
}

export function basicAuthorization(
  username: string,
  password: string,
  credentialObtained?: (value: string) => void,
) {
  const bytes = new TextEncoder().encode(`${username}:${password}`)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const encoded = btoa(binary)
  credentialObtained?.(encoded)
  return `Basic ${encoded}`
}
