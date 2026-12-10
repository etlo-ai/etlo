import { publicFetch, type PublicFetchOptions } from '../shared/net.ts'

const MAX_CHARS = 40_000
const MAX_BYTES = 1_000_000

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
  nbsp: ' ',
}

function htmlToText(html: string) {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/pre|\/section|\/table)[^>]*>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (entity, name: string) => ENTITIES[name] ?? entity)
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

async function readCapped(response: Response, maxBytes: number) {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  while (reader && size < maxBytes) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.length
  }
  const capped = size >= maxBytes
  if (capped) await reader?.cancel()
  return { text: new TextDecoder().decode(Buffer.concat(chunks).subarray(0, maxBytes)), capped }
}

export async function readUrl(
  input: string,
  signal?: AbortSignal,
  options: Pick<PublicFetchOptions, 'allowPrivateNetwork'> = {},
) {
  const { response, url } = await publicFetch(
    input,
    {
      headers: {
        'user-agent': 'Etlo connector builder',
        accept: 'text/html,application/json,text/plain,*/*',
      },
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    },
    options,
  )
  const contentType = response.headers.get('content-type') ?? ''
  let { text, capped } = await readCapped(response, MAX_BYTES)
  if (contentType.includes('html')) {
    text = htmlToText(text)
  } else if (contentType.includes('json')) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 1)
    } catch {}
  }
  return {
    url: url.toString(),
    status: response.status,
    contentType,
    text: text.slice(0, MAX_CHARS),
    truncated: capped || text.length > MAX_CHARS,
  }
}
