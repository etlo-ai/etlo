import { charUtf8Bytes, FileFormatError } from './csv-reader.ts'
import { MAX_FILE_LINE_MB, type StreamSpec } from './spec.ts'

export type XmlStreamFile = Extract<NonNullable<StreamSpec['file']>, { format: 'xml' }>

type Bytes = Uint8Array<ArrayBuffer>

type XmlState =
  | 'text'
  | 'text_entity'
  | 'tag_open'
  | 'bang'
  | 'comment'
  | 'cdata'
  | 'pi'
  | 'open_name'
  | 'tag_space'
  | 'attr_name'
  | 'attr_after_name'
  | 'attr_after_eq'
  | 'attr_val'
  | 'attr_entity'
  | 'self_close'
  | 'close_name'
  | 'close_space'

interface XmlFrame {
  name: string
  attrs: Record<string, string>
  children: Record<string, unknown>
  text: string
  hasChildren: boolean
  hasAttrs: boolean
  hasCdata: boolean
}

const SLICE_BYTES = 64 * 1024
const MAX_RECORD_BYTES = MAX_FILE_LINE_MB * 1024 * 1024
const MAX_DEPTH = 512
const MAX_ENTITY_LENGTH = 32

const PREDEFINED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

function isXmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
}

function isNameStart(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code === 0x3a ||
    code >= 0x80
  )
}

function isNameChar(code: number): boolean {
  return isNameStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x2e
}

function decodeNumericEntity(body: string): string {
  const hex = body.startsWith('x') || body.startsWith('X')
  const digits = hex ? body.slice(1) : body
  const pattern = hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/
  if (!pattern.test(digits)) {
    throw new FileFormatError(`malformed XML numeric character reference "&#${body};"`)
  }
  const code = Number.parseInt(digits, hex ? 16 : 10)
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    throw new FileFormatError(`invalid XML character code "&#${body};"`)
  }
  return String.fromCodePoint(code)
}

function decodeEntity(name: string): string {
  if (name === '') throw new FileFormatError('malformed XML entity reference "&;"')
  if (name.startsWith('#')) return decodeNumericEntity(name.slice(1))
  const known = PREDEFINED_ENTITIES[name]
  if (known !== undefined) return known
  throw new FileFormatError(`unsupported XML entity "&${name};": DTDs and custom entities are disabled`)
}

function buildObject(frame: XmlFrame): Record<string, unknown> {
  const record: Record<string, unknown> = {}
  if (frame.hasAttrs) {
    for (const [key, value] of Object.entries(frame.attrs)) record[`@${key}`] = value
  }
  if (frame.hasChildren) {
    for (const [key, value] of Object.entries(frame.children)) record[key] = value
  }
  const text = frame.hasCdata ? frame.text : frame.text.trim()
  if (text !== '') record['#text'] = text
  return record
}

function finalizeChild(frame: XmlFrame): unknown {
  if (frame.hasAttrs || frame.hasChildren) return buildObject(frame)
  if (frame.hasCdata) return frame.text
  const trimmed = frame.text.trim()
  return trimmed === '' ? null : trimmed
}

function appendChild(parent: XmlFrame, name: string, value: unknown, forceArrays: ReadonlySet<string>) {
  parent.hasChildren = true
  if (!Object.hasOwn(parent.children, name)) {
    parent.children[name] = forceArrays.has(name) ? [value] : value
    return
  }
  const existing = parent.children[name]
  if (Array.isArray(existing)) existing.push(value)
  else parent.children[name] = [existing, value]
}

function longRecordMessage(record: number) {
  return `record ${record.toLocaleString('en')} of the file is longer than ${MAX_FILE_LINE_MB} MB, the most a record may hold`
}

class XmlParser {
  private readonly targetPath: string[]
  private readonly forceArrays: Set<string>
  private readonly path: string[] = []
  private readonly captureStack: XmlFrame[] = []
  private state: XmlState = 'text'
  private hasRoot = false
  private tagBytes = 0
  private recordBytes = 0
  private nameBuf = ''
  private attrNameBuf = ''
  private attrValBuf = ''
  private attrQuote = '"'
  private attrs: Record<string, string> = {}
  private hasAttrs = false
  private entityBuf = ''
  private bangBuf = ''
  private dashCount = 0
  private bracketCount = 0
  private prevQuestion = false
  private pending: Record<string, unknown>[] = []

  constructor(
    file: XmlStreamFile,
    private readonly counter: { count: number },
  ) {
    this.targetPath = file.recordPath.split('.')
    this.forceArrays = new Set(file.forceArrays)
  }

  push(text: string): Record<string, unknown>[] {
    let i = 0
    while (i < text.length) {
      if (this.state === 'text') {
        i = this.consumeText(text, i)
        continue
      }
      this.step(text[i] ?? '', text.charCodeAt(i))
      i++
    }
    return this.drain()
  }

  end(): Record<string, unknown>[] {
    if (this.state !== 'text' || !this.hasRoot || this.path.length > 0) {
      throw new FileFormatError('malformed XML: unexpected end of file')
    }
    return this.drain()
  }

  private drain(): Record<string, unknown>[] {
    if (this.pending.length === 0) return []
    const ready = this.pending
    this.pending = []
    return ready
  }

  private consumeText(text: string, start: number): number {
    let i = start
    while (i < text.length) {
      const code = text.charCodeAt(i)
      if (code === 0x3c || code === 0x26) break
      i++
    }
    if (i > start) this.acceptTextChunk(text.slice(start, i))
    if (i >= text.length) return i
    const delim = text.charCodeAt(i)
    if (delim === 0x3c) {
      this.tagBytes = 0
      this.addTagBytes(1)
      this.state = 'tag_open'
      return i + 1
    }
    if (this.path.length === 0) {
      throw new FileFormatError('malformed XML: unexpected entity outside root element')
    }
    if (this.captureStack.length > 0) this.addRecordBytes(1)
    this.entityBuf = ''
    this.state = 'text_entity'
    return i + 1
  }

  private acceptTextChunk(chunk: string) {
    if (this.path.length === 0) {
      if (chunk.trim() !== '') {
        throw new FileFormatError('malformed XML: unexpected text outside root element')
      }
      return
    }
    const frame = this.captureStack[this.captureStack.length - 1]
    if (!frame) return
    this.addRecordBytes(Buffer.byteLength(chunk, 'utf8'))
    frame.text += chunk
  }

  private step(ch: string, code: number) {
    switch (this.state) {
      case 'text':
        return
      case 'text_entity':
        this.stepTextEntity(ch, code)
        return
      case 'tag_open':
        this.stepTagOpen(ch, code)
        return
      case 'bang':
        this.stepBang(ch, code)
        return
      case 'comment':
        this.stepComment(ch, code)
        return
      case 'cdata':
        this.stepCdata(ch, code)
        return
      case 'pi':
        this.stepPi(ch, code)
        return
      case 'open_name':
        this.stepOpenName(ch, code)
        return
      case 'tag_space':
        this.stepTagSpace(ch, code)
        return
      case 'attr_name':
        this.stepAttrName(ch, code)
        return
      case 'attr_after_name':
        this.stepAttrAfterName(ch, code)
        return
      case 'attr_after_eq':
        this.stepAttrAfterEq(ch, code)
        return
      case 'attr_val':
        this.stepAttrVal(ch, code)
        return
      case 'attr_entity':
        this.stepAttrEntity(ch, code)
        return
      case 'self_close':
        this.stepSelfClose(ch, code)
        return
      case 'close_name':
        this.stepCloseName(ch, code)
        return
      case 'close_space':
        this.stepCloseSpace(ch, code)
        return
    }
  }

  private stepTextEntity(ch: string, code: number) {
    if (this.captureStack.length > 0) this.addRecordBytes(charUtf8Bytes(code))
    if (ch === ';') {
      const decoded = decodeEntity(this.entityBuf)
      const frame = this.captureStack[this.captureStack.length - 1]
      if (frame) frame.text += decoded
      this.state = 'text'
      return
    }
    if (ch === '<' || ch === '&' || this.entityBuf.length >= MAX_ENTITY_LENGTH) {
      throw new FileFormatError('malformed XML entity reference')
    }
    this.entityBuf += ch
  }

  private stepTagOpen(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (ch === '/') {
      this.nameBuf = ''
      this.state = 'close_name'
      return
    }
    if (ch === '?') {
      this.prevQuestion = false
      this.state = 'pi'
      return
    }
    if (ch === '!') {
      this.bangBuf = ''
      this.state = 'bang'
      return
    }
    if (!isNameStart(code)) throw new FileFormatError('malformed XML: invalid tag start')
    if (this.hasRoot && this.path.length === 0) {
      throw new FileFormatError('malformed XML: multiple root elements')
    }
    this.nameBuf = ch
    this.attrs = {}
    this.hasAttrs = false
    this.state = 'open_name'
  }

  private stepBang(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    this.bangBuf += ch
    if (this.bangBuf === '--') {
      this.dashCount = 0
      this.state = 'comment'
      return
    }
    if (this.bangBuf === '[CDATA[') {
      if (this.path.length === 0) throw new FileFormatError('malformed XML: CDATA outside root element')
      const frame = this.captureStack[this.captureStack.length - 1]
      if (frame) frame.hasCdata = true
      this.bracketCount = 0
      this.state = 'cdata'
      return
    }
    if ('--'.startsWith(this.bangBuf) || '[CDATA['.startsWith(this.bangBuf)) return
    throw new FileFormatError('XML DTD declarations and external entities are not allowed')
  }

  private stepComment(ch: string, code: number) {
    if (this.captureStack.length > 0) this.addRecordBytes(charUtf8Bytes(code))
    if (ch === '>' && this.dashCount >= 2) {
      this.dashCount = 0
      this.state = 'text'
      return
    }
    this.dashCount = ch === '-' ? this.dashCount + 1 : 0
  }

  private stepCdata(ch: string, code: number) {
    const frame = this.captureStack[this.captureStack.length - 1]
    if (frame) this.addRecordBytes(charUtf8Bytes(code))
    if (ch === ']') {
      this.bracketCount++
      return
    }
    if (ch === '>' && this.bracketCount >= 2) {
      if (frame && this.bracketCount > 2) frame.text += ']'.repeat(this.bracketCount - 2)
      this.bracketCount = 0
      this.state = 'text'
      return
    }
    if (frame && this.bracketCount > 0) frame.text += ']'.repeat(this.bracketCount)
    this.bracketCount = 0
    if (frame) frame.text += ch
  }

  private stepPi(ch: string, code: number) {
    if (this.captureStack.length > 0) this.addRecordBytes(charUtf8Bytes(code))
    if (this.prevQuestion && ch === '>') {
      this.prevQuestion = false
      this.state = 'text'
      return
    }
    this.prevQuestion = ch === '?'
  }

  private stepOpenName(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (ch === '>') {
      this.enterElement(false)
      this.state = 'text'
      return
    }
    if (ch === '/') {
      this.state = 'self_close'
      return
    }
    if (isXmlSpace(code)) {
      this.state = 'tag_space'
      return
    }
    if (!isNameChar(code)) throw new FileFormatError('malformed XML: invalid element name')
    this.nameBuf += ch
  }

  private stepTagSpace(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (isXmlSpace(code)) return
    if (ch === '>') {
      this.enterElement(false)
      this.state = 'text'
      return
    }
    if (ch === '/') {
      this.state = 'self_close'
      return
    }
    if (!isNameStart(code)) throw new FileFormatError('malformed XML: invalid attribute name')
    this.attrNameBuf = ch
    this.state = 'attr_name'
  }

  private stepAttrName(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (ch === '=') {
      this.state = 'attr_after_eq'
      return
    }
    if (isXmlSpace(code)) {
      this.state = 'attr_after_name'
      return
    }
    if (!isNameChar(code)) throw new FileFormatError('malformed XML: invalid attribute name')
    this.attrNameBuf += ch
  }

  private stepAttrAfterName(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (isXmlSpace(code)) return
    if (ch === '=') {
      this.state = 'attr_after_eq'
      return
    }
    throw new FileFormatError('malformed XML: expected "=" after attribute name')
  }

  private stepAttrAfterEq(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (isXmlSpace(code)) return
    if (ch === '"' || ch === "'") {
      this.attrQuote = ch
      this.attrValBuf = ''
      this.state = 'attr_val'
      return
    }
    throw new FileFormatError('malformed XML: expected quoted attribute value')
  }

  private stepAttrVal(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (ch === this.attrQuote) {
      this.attrs[this.attrNameBuf] = this.attrValBuf
      this.hasAttrs = true
      this.state = 'tag_space'
      return
    }
    if (ch === '&') {
      this.entityBuf = ''
      this.state = 'attr_entity'
      return
    }
    if (ch === '<') throw new FileFormatError('malformed XML: "<" is not allowed in attribute value')
    this.attrValBuf += ch
  }

  private stepAttrEntity(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (ch === ';') {
      this.attrValBuf += decodeEntity(this.entityBuf)
      this.state = 'attr_val'
      return
    }
    if (ch === '<' || ch === '&' || this.entityBuf.length >= MAX_ENTITY_LENGTH) {
      throw new FileFormatError('malformed XML entity reference')
    }
    this.entityBuf += ch
  }

  private stepSelfClose(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (ch !== '>') throw new FileFormatError('malformed XML: expected ">" after "/"')
    this.enterElement(true)
    this.state = 'text'
  }

  private stepCloseName(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (ch === '>') {
      this.leaveElement(this.nameBuf)
      this.state = 'text'
      return
    }
    if (isXmlSpace(code)) {
      this.state = 'close_space'
      return
    }
    if (!isNameChar(code)) throw new FileFormatError('malformed XML: invalid closing tag')
    this.nameBuf += ch
  }

  private stepCloseSpace(ch: string, code: number) {
    this.addTagBytes(charUtf8Bytes(code))
    if (isXmlSpace(code)) return
    if (ch !== '>') throw new FileFormatError('malformed XML: invalid closing tag')
    this.leaveElement(this.nameBuf)
    this.state = 'text'
  }

  private enterElement(selfClosing: boolean) {
    this.hasRoot = true
    if (this.path.length >= MAX_DEPTH) {
      throw new FileFormatError(`malformed XML: nesting exceeds ${MAX_DEPTH} levels`)
    }
    this.path.push(this.nameBuf)
    if (this.captureStack.length === 0 && this.matchesRecordPath()) {
      this.recordBytes = 0
      this.addRecordBytes(this.tagBytes)
      this.captureStack.push(this.newFrame())
    } else if (this.captureStack.length > 0) {
      this.captureStack.push(this.newFrame())
    }
    if (selfClosing) this.leaveElement(this.nameBuf)
  }

  private leaveElement(name: string) {
    const expected = this.path.at(-1)
    if (name === '' || expected !== name) {
      throw new FileFormatError(`malformed XML: mismatched closing tag "</${name}>"`)
    }
    this.path.pop()
    if (this.captureStack.length === 0) return
    const frame = this.captureStack.pop()
    if (!frame) return
    if (this.captureStack.length === 0) {
      this.counter.count++
      this.pending.push(buildObject(frame))
      this.recordBytes = 0
      return
    }
    const parent = this.captureStack[this.captureStack.length - 1]
    if (parent) appendChild(parent, frame.name, finalizeChild(frame), this.forceArrays)
  }

  private newFrame(): XmlFrame {
    return {
      name: this.nameBuf,
      attrs: this.attrs,
      children: {},
      text: '',
      hasChildren: false,
      hasAttrs: this.hasAttrs,
      hasCdata: false,
    }
  }

  private matchesRecordPath(): boolean {
    if (this.path.length !== this.targetPath.length) return false
    for (let i = 0; i < this.targetPath.length; i++) {
      if (this.path[i] !== this.targetPath[i]) return false
    }
    return true
  }

  private addTagBytes(bytes: number) {
    this.tagBytes += bytes
    if (this.captureStack.length > 0) {
      this.addRecordBytes(bytes)
    } else if (this.tagBytes > MAX_RECORD_BYTES) {
      throw new FileFormatError(longRecordMessage(this.counter.count + 1))
    }
  }

  private addRecordBytes(bytes: number) {
    this.recordBytes += bytes
    if (this.recordBytes > MAX_RECORD_BYTES) {
      throw new FileFormatError(longRecordMessage(this.counter.count + 1))
    }
  }
}

export async function* xmlRecordBatches(
  stream: ReadableStream<Bytes>,
  file: XmlStreamFile,
  counter: { count: number },
  signal: AbortSignal,
): AsyncGenerator<Record<string, unknown>[]> {
  const parser = new XmlParser(file, counter)
  const decoder = new TextDecoder('utf-8')
  const reader = stream.getReader()
  try {
    for (;;) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      const bytes = chunk.value
      for (let at = 0; at < bytes.length; at += SLICE_BYTES) {
        signal.throwIfAborted()
        const slice = bytes.subarray(at, Math.min(at + SLICE_BYTES, bytes.length))
        const text = decoder.decode(slice, { stream: true })
        const ready = parser.push(text)
        if (ready.length > 0) yield ready
      }
    }
    signal.throwIfAborted()
    const tail = decoder.decode()
    if (tail.length > 0) {
      const ready = parser.push(tail)
      if (ready.length > 0) yield ready
    }
    const final = parser.end()
    if (final.length > 0) yield final
  } finally {
    await reader.cancel().catch(() => {})
  }
}
