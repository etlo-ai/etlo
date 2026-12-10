const NEWLINE = 0x0a

const NULL_FIELD = '\\N'

const ESCAPED: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' }

const ESCAPE = /\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g

export type CopyRow = (string | null)[]

function unescaped(field: string) {
  return field.replace(ESCAPE, (_match, code: string) => {
    const first = code.charCodeAt(0)
    if (code.length > 1 && first === 120) return String.fromCharCode(parseInt(code.slice(1), 16))
    if (first >= 48 && first <= 55) return String.fromCharCode(parseInt(code, 8))
    return ESCAPED[code] ?? code
  })
}

function rowOf(line: string): CopyRow {
  const fields: CopyRow = line.split('\t')
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]
    if (field === NULL_FIELD) fields[i] = null
    else if (field !== null && field !== undefined && field.includes('\\')) fields[i] = unescaped(field)
  }
  return fields
}

export class CopyTextRows {
  private held: Buffer[] = []

  push(chunk: Uint8Array): CopyRow[] {
    const view = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const lastInView = view.lastIndexOf(NEWLINE)
    if (lastInView < 0) {
      if (view.length > 0) this.held.push(Buffer.from(view))
      return []
    }
    const prefix = lastInView === 0 ? Buffer.alloc(0) : view.subarray(0, lastInView)
    const complete = this.held.length > 0 ? Buffer.concat([...this.held, prefix]) : prefix
    this.held = lastInView + 1 < view.length ? [Buffer.from(view.subarray(lastInView + 1))] : []
    const lines = complete.toString('utf8').split('\n')
    const rows: CopyRow[] = []
    for (const line of lines) rows.push(rowOf(line))
    return rows
  }

  end() {
    if (this.held.length > 0) {
      throw new Error("Postgres' COPY ended inside a row, so the read stopped rather than drop it")
    }
  }
}
