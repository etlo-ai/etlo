export const CLIENT_IP_HEADER = 'x-client-ip'

export function ownOrigins(request: Request | undefined) {
  if (!request || !URL.canParse(request.url)) return []
  const url = new URL(request.url)
  const port = url.port ? `:${url.port}` : ''
  return [url.origin, `http://localhost${port}`, `http://127.0.0.1${port}`, `http://[::1]${port}`]
}
