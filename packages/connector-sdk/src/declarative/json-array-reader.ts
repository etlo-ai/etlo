import { parseResponseJson } from '../connector.ts'
import { charUtf8Bytes, FileFormatError } from './csv-reader.ts'
import { MAX_FILE_LINE_MB, type StreamSpec } from './spec.ts'

export type JsonArrayStreamFile = Extract<NonNullable<StreamSpec['file']>, { format: 'json_array' }>

const EVERY = Symbol('every')

type Bytes = Uint8Array<ArrayBuffer>
type PathStep = string | number | typeof EVERY
type ScanMode = 'expect' | 'string' | 'number' | 'literal'
type CaptureMode = 'none' | 'container' | 'string' | 'primitive'
type NumberPhase = 'neg' | 'zero' | 'int' | 'dot' | 'frac' | 'exp' | 'exp_sign' | 'exp_dig'

interface Container {
  kind: 'array' | 'object'
  state: 'start' | 'value' | 'after_value' | 'key' | 'colon'
  index: number
  keyMatches: boolean
  matching: boolean
  isTargetArray: boolean
}

const SLICE_BYTES = 64 * 1024
const MAX_RECORD_BYTES = MAX_FILE_LINE_MB * 1024 * 1024
const MAX_DEPTH = 512
const PATH_SEGMENT = /^([^[\]]*)((?:\[(?:\*|\d+)\])*)$/

function compileSteps(recordsPath: string): PathStep[] {
  if (recordsPath === '') return [EVERY]
  const steps: PathStep[] = []
  for (const segment of recordsPath.split('.')) {
    const match = PATH_SEGMENT.exec(segment)
    if (!match) continue
    if (match[1]) steps.push(match[1])
    for (const [, index] of (match[2] ?? '').matchAll(/\[(\*|\d+)\]/g)) {
      steps.push(index === '*' ? EVERY : Number(index))
    }
  }
  if (steps.at(-1) !== EVERY) steps.push(EVERY)
  return steps
}

function isJsonSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39
}

function isHexDigit(code: number): boolean {
  return isDigit(code) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66)
}

function isPrimitiveTerminator(code: number): boolean {
  return isJsonSpace(code) || code === 0x2c || code === 0x5d || code === 0x7d
}

function isEscapeChar(ch: string): boolean {
  return (
    ch === '"' ||
    ch === '\\' ||
    ch === '/' ||
    ch === 'b' ||
    ch === 'f' ||
    ch === 'n' ||
    ch === 'r' ||
    ch === 't' ||
    ch === 'u'
  )
}

function longRecordMessage(record: number) {
  return `record ${record.toLocaleString('en')} of the file is longer than ${MAX_FILE_LINE_MB} MB, the most a record may hold`
}

const isExp = (ch: string) => ch === 'e' || ch === 'E'

const NUMBER_TRANSITIONS: Record<NumberPhase, (ch: string, code: number) => NumberPhase | undefined> = {
  neg: (ch, code) => (ch === '0' ? 'zero' : isDigit(code) ? 'int' : undefined),
  zero: (ch) => (ch === '.' ? 'dot' : isExp(ch) ? 'exp' : undefined),
  int: (ch, code) => (isDigit(code) ? 'int' : ch === '.' ? 'dot' : isExp(ch) ? 'exp' : undefined),
  dot: (_ch, code) => (isDigit(code) ? 'frac' : undefined),
  frac: (ch, code) => (isDigit(code) ? 'frac' : isExp(ch) ? 'exp' : undefined),
  exp: (ch, code) => (ch === '+' || ch === '-' ? 'exp_sign' : isDigit(code) ? 'exp_dig' : undefined),
  exp_sign: (_ch, code) => (isDigit(code) ? 'exp_dig' : undefined),
  exp_dig: (_ch, code) => (isDigit(code) ? 'exp_dig' : undefined),
}

function nextNumberPhase(phase: NumberPhase, ch: string, code: number): NumberPhase | undefined {
  return NUMBER_TRANSITIONS[phase](ch, code)
}

function isValidNumberEnd(phase: NumberPhase): boolean {
  return phase === 'zero' || phase === 'int' || phase === 'frac' || phase === 'exp_dig'
}

class JsonArrayParser {
  private readonly recordsPath: string
  private readonly steps: PathStep[]
  private readonly firstWildcardDepth: number
  private readonly hasWildcardPrefix: boolean
  private readonly stack: Container[] = []
  private scanMode: ScanMode = 'expect'
  private captureMode: CaptureMode = 'none'
  private captureParts: string[] = []
  private captureBytes = 0
  private captureDepth = 0
  private captureInString = false
  private captureEscaped = false
  private rootStarted = false
  private rootDone = false
  private matchedTarget = false
  private matchedFirstWildcard = false
  private strReadingKey = false
  private strCaptureKey = false
  private strKeyBuf = ''
  private strKeyBytes = 0
  private strEscaped = false
  private strHexLeft = 0
  private numPhase: NumberPhase = 'zero'
  private literalExpected = ''
  private literalIndex = 0
  private pending: unknown[] = []

  constructor(
    file: JsonArrayStreamFile,
    private readonly counter: { count: number },
  ) {
    this.recordsPath = file.recordsPath
    this.steps = compileSteps(file.recordsPath)
    this.firstWildcardDepth = this.steps.indexOf(EVERY)
    this.hasWildcardPrefix = this.firstWildcardDepth >= 0 && this.firstWildcardDepth < this.steps.length - 1
  }

  push(text: string): unknown[] {
    let i = 0
    while (i < text.length) {
      if (this.captureMode !== 'none') {
        i = this.consumeCapture(text, i)
        continue
      }
      const ch = text[i] ?? ''
      const code = text.charCodeAt(i)
      if (this.scanMode === 'string') {
        this.stepString(ch, code)
        i++
      } else if (this.scanMode === 'number') {
        if (this.stepNumber(ch, code)) i++
      } else if (this.scanMode === 'literal') {
        this.stepLiteral(ch)
        i++
      } else {
        this.stepExpect(ch, code)
        i++
      }
    }
    return this.drain()
  }

  end(): unknown[] {
    this.finishOpenToken()
    if (!this.rootDone || this.stack.length > 0) {
      throw new FileFormatError('invalid JSON: unexpected end of file')
    }
    const matched = this.hasWildcardPrefix ? this.matchedFirstWildcard : this.matchedTarget
    if (!matched) throw new FileFormatError(this.notArrayMessage())
    return this.drain()
  }

  private finishOpenToken() {
    if (this.captureMode === 'primitive') this.finishCapture()
    else if (this.captureMode !== 'none') throw new FileFormatError('invalid JSON: unexpected end of file')
    if (this.scanMode === 'number') this.finishNumber()
    else if (this.scanMode !== 'expect') throw new FileFormatError('invalid JSON: unexpected end of file')
  }

  private drain(): unknown[] {
    if (this.pending.length === 0) return []
    const ready = this.pending
    this.pending = []
    return ready
  }

  private notArrayMessage() {
    if (this.recordsPath === '') return "the file isn't a JSON array"
    return `recordsPath "${this.recordsPath}" did not point to a JSON array`
  }

  private consumeCapture(text: string, start: number): number {
    switch (this.captureMode) {
      case 'none':
        return start
      case 'container':
        return this.consumeContainerCapture(text, start)
      case 'string':
        return this.consumeStringCapture(text, start)
      case 'primitive':
        return this.consumePrimitiveCapture(text, start)
    }
  }

  private consumeContainerCapture(text: string, start: number): number {
    let i = start
    while (i < text.length) {
      const code = text.charCodeAt(i)
      this.addCaptureBytes(charUtf8Bytes(code))
      if (this.advanceContainerChar(code)) {
        this.captureParts.push(text.slice(start, i + 1))
        this.finishCapture()
        return i + 1
      }
      i++
    }
    if (i > start) this.captureParts.push(text.slice(start, i))
    return i
  }

  private advanceContainerChar(code: number): boolean {
    if (this.captureInString) {
      this.advanceCaptureString(code)
      return false
    }
    if (code === 0x22) {
      this.captureInString = true
      return false
    }
    if (code === 0x7b || code === 0x5b) {
      this.captureDepth++
      if (this.captureDepth > MAX_DEPTH) {
        throw new FileFormatError(`invalid JSON: nesting exceeds ${MAX_DEPTH} levels`)
      }
      return false
    }
    if (code === 0x7d || code === 0x5d) {
      this.captureDepth--
      return this.captureDepth === 0
    }
    return false
  }

  private consumeStringCapture(text: string, start: number): number {
    let i = start
    while (i < text.length) {
      const code = text.charCodeAt(i)
      this.addCaptureBytes(charUtf8Bytes(code))
      if (this.captureEscaped) {
        this.captureEscaped = false
      } else if (code === 0x5c) {
        this.captureEscaped = true
      } else if (code === 0x22) {
        this.captureParts.push(text.slice(start, i + 1))
        this.finishCapture()
        return i + 1
      }
      i++
    }
    if (i > start) this.captureParts.push(text.slice(start, i))
    return i
  }

  private consumePrimitiveCapture(text: string, start: number): number {
    let i = start
    while (i < text.length) {
      const code = text.charCodeAt(i)
      if (isPrimitiveTerminator(code)) {
        if (i > start) this.captureParts.push(text.slice(start, i))
        this.finishCapture()
        return i
      }
      this.addCaptureBytes(charUtf8Bytes(code))
      i++
    }
    if (i > start) this.captureParts.push(text.slice(start, i))
    return i
  }

  private advanceCaptureString(code: number) {
    if (this.captureEscaped) {
      this.captureEscaped = false
    } else if (code === 0x5c) {
      this.captureEscaped = true
    } else if (code === 0x22) {
      this.captureInString = false
    }
  }

  private addCaptureBytes(bytes: number) {
    this.captureBytes += bytes
    if (this.captureBytes > MAX_RECORD_BYTES) {
      throw new FileFormatError(longRecordMessage(this.counter.count + 1))
    }
  }

  private finishCapture() {
    const raw = this.captureParts.join('')
    this.captureParts = []
    this.captureBytes = 0
    this.captureMode = 'none'
    this.captureDepth = 0
    this.captureInString = false
    this.captureEscaped = false
    let parsed: unknown
    try {
      parsed = parseResponseJson(raw)
    } catch {
      const number = (this.counter.count + 1).toLocaleString('en')
      throw new FileFormatError(`record ${number} of the file isn't valid JSON`)
    }
    this.counter.count++
    this.pending.push(parsed)
    this.afterValue()
  }

  private stepExpect(ch: string, code: number) {
    if (isJsonSpace(code)) return
    const top = this.stack[this.stack.length - 1]
    if (!top) {
      if (this.rootStarted) throw new FileFormatError(`invalid JSON: unexpected token "${ch}" after document`)
      this.rootStarted = true
      this.startValue(ch, code)
      return
    }
    if (top.kind === 'array') this.stepArrayExpect(top, ch, code)
    else this.stepObjectExpect(top, ch, code)
  }

  private stepArrayExpect(top: Container, ch: string, code: number) {
    if (top.state === 'start') {
      if (ch === ']') {
        this.stack.pop()
        this.afterValue()
        return
      }
      this.startValue(ch, code)
      return
    }
    if (top.state === 'value') {
      this.startValue(ch, code)
      return
    }
    if (ch === ',') {
      top.index++
      top.state = 'value'
      return
    }
    if (ch === ']') {
      this.stack.pop()
      this.afterValue()
      return
    }
    throw new FileFormatError(`invalid JSON: expected "," or "]" in array, got "${ch}"`)
  }

  private stepObjectExpect(top: Container, ch: string, code: number) {
    switch (top.state) {
      case 'start':
        if (ch === '}') {
          this.stack.pop()
          this.afterValue()
          return
        }
        this.expectObjectKey(top, ch)
        return
      case 'key':
        this.expectObjectKey(top, ch)
        return
      case 'colon':
        if (ch !== ':') throw new FileFormatError(`invalid JSON: expected ":" after key, got "${ch}"`)
        top.state = 'value'
        return
      case 'value':
        this.startValue(ch, code)
        return
      case 'after_value':
        if (ch === ',') {
          top.state = 'key'
          return
        }
        if (ch === '}') {
          this.stack.pop()
          this.afterValue()
          return
        }
        throw new FileFormatError(`invalid JSON: expected "," or "}" in object, got "${ch}"`)
    }
  }

  private expectObjectKey(top: Container, ch: string) {
    if (ch !== '"') throw new FileFormatError(`invalid JSON: expected object key string, got "${ch}"`)
    this.beginString(true, top.matching)
  }

  private currentValueMatches(): boolean {
    const depth = this.stack.length
    if (depth === 0) return true
    const parent = this.stack[depth - 1]
    if (!parent || !parent.matching) return false
    if (parent.kind === 'object') return parent.keyMatches
    const step = this.steps[depth - 1]
    return step === EVERY || step === parent.index
  }

  private startValue(ch: string, code: number) {
    const depth = this.stack.length
    const matching = this.currentValueMatches()
    if (matching && depth === this.steps.length) {
      this.beginCapture(ch, code)
      return
    }
    if (matching) {
      this.startMatchedContainer(depth, ch, code)
      return
    }
    this.startSkippedValue(ch, code)
  }

  private startMatchedContainer(depth: number, ch: string, code: number) {
    const step = this.steps[depth]
    const insideWildcard = this.hasWildcardPrefix && depth > this.firstWildcardDepth
    if (typeof step === 'string') {
      if (ch === '{') {
        this.pushContainer('object', true, false)
        return
      }
      if (insideWildcard) {
        this.startSkippedValue(ch, code)
        return
      }
      throw new FileFormatError(this.notArrayMessage())
    }
    if (ch === '[') {
      const isTarget = depth === this.steps.length - 1
      if (isTarget) this.matchedTarget = true
      if (depth === this.firstWildcardDepth) this.matchedFirstWildcard = true
      this.pushContainer('array', true, isTarget)
      return
    }
    if (insideWildcard && ch === 'n') {
      this.startSkippedValue(ch, code)
      return
    }
    throw new FileFormatError(this.notArrayMessage())
  }

  private startSkippedValue(ch: string, code: number) {
    if (ch === '{') {
      this.pushContainer('object', false, false)
    } else if (ch === '[') {
      this.pushContainer('array', false, false)
    } else if (ch === '"') {
      this.beginString(false, false)
    } else if (ch === 't') {
      this.beginLiteral('true')
    } else if (ch === 'f') {
      this.beginLiteral('false')
    } else if (ch === 'n') {
      this.beginLiteral('null')
    } else if (ch === '-' || isDigit(code)) {
      this.beginNumber(ch)
    } else {
      throw new FileFormatError(`invalid JSON: unexpected token "${ch}"`)
    }
  }

  private beginCapture(ch: string, code: number) {
    this.captureParts = [ch]
    this.captureBytes = 0
    this.addCaptureBytes(charUtf8Bytes(code))
    this.captureInString = false
    this.captureEscaped = false
    if (ch === '{' || ch === '[') {
      this.captureMode = 'container'
      this.captureDepth = 1
    } else if (ch === '"') {
      this.captureMode = 'string'
    } else if (ch === '-' || isDigit(code) || ch === 't' || ch === 'f' || ch === 'n') {
      this.captureMode = 'primitive'
    } else {
      throw new FileFormatError(`invalid JSON: unexpected token "${ch}"`)
    }
  }

  private pushContainer(kind: 'array' | 'object', matching: boolean, isTargetArray: boolean) {
    if (this.stack.length >= MAX_DEPTH) {
      throw new FileFormatError(`invalid JSON: nesting exceeds ${MAX_DEPTH} levels`)
    }
    this.stack.push({ kind, state: 'start', index: 0, keyMatches: false, matching, isTargetArray })
  }

  private afterValue() {
    const top = this.stack[this.stack.length - 1]
    if (!top) {
      this.rootDone = true
      return
    }
    top.state = 'after_value'
  }

  private beginString(readingKey: boolean, captureKey: boolean) {
    this.scanMode = 'string'
    this.strReadingKey = readingKey
    this.strCaptureKey = captureKey
    this.strKeyBuf = ''
    this.strKeyBytes = 0
    this.strEscaped = false
    this.strHexLeft = 0
  }

  private stepString(ch: string, code: number) {
    if (this.strHexLeft > 0 || this.strEscaped) {
      this.stepStringEscape(ch, code)
      return
    }
    if (ch === '\\') {
      this.strEscaped = true
      this.appendKeyChar(ch, code)
      return
    }
    if (ch === '"') {
      this.finishString()
      return
    }
    if (code < 0x20) throw new FileFormatError('invalid JSON: unescaped control character in string')
    this.appendKeyChar(ch, code)
  }

  private stepStringEscape(ch: string, code: number) {
    if (this.strHexLeft > 0) {
      if (!isHexDigit(code)) throw new FileFormatError('invalid JSON: bad unicode escape')
      this.strHexLeft--
    } else {
      if (!isEscapeChar(ch)) throw new FileFormatError(`invalid JSON: bad escape "\\${ch}"`)
      this.strEscaped = false
      if (ch === 'u') this.strHexLeft = 4
    }
    this.appendKeyChar(ch, code)
  }

  private appendKeyChar(ch: string, code: number) {
    if (!this.strCaptureKey) return
    this.strKeyBytes += charUtf8Bytes(code)
    if (this.strKeyBytes > MAX_RECORD_BYTES) {
      throw new FileFormatError(longRecordMessage(this.counter.count + 1))
    }
    this.strKeyBuf += ch
  }

  private finishString() {
    this.scanMode = 'expect'
    if (!this.strReadingKey) {
      this.afterValue()
      return
    }
    const top = this.stack[this.stack.length - 1]
    if (!top) return
    if (this.strCaptureKey) {
      const key = JSON.parse(`"${this.strKeyBuf}"`) as string
      top.keyMatches = key === this.steps[this.stack.length - 1]
    } else {
      top.keyMatches = false
    }
    top.state = 'colon'
  }

  private beginNumber(ch: string) {
    this.scanMode = 'number'
    if (ch === '-') this.numPhase = 'neg'
    else if (ch === '0') this.numPhase = 'zero'
    else this.numPhase = 'int'
  }

  private stepNumber(ch: string, code: number): boolean {
    const next = nextNumberPhase(this.numPhase, ch, code)
    if (next !== undefined) {
      this.numPhase = next
      return true
    }
    this.finishNumber()
    return false
  }

  private finishNumber() {
    if (!isValidNumberEnd(this.numPhase)) {
      throw new FileFormatError('invalid JSON: malformed number')
    }
    this.scanMode = 'expect'
    this.afterValue()
  }

  private beginLiteral(expected: string) {
    this.scanMode = 'literal'
    this.literalExpected = expected
    this.literalIndex = 1
  }

  private stepLiteral(ch: string) {
    if (ch !== this.literalExpected[this.literalIndex]) {
      throw new FileFormatError(`invalid JSON: unexpected token "${ch}"`)
    }
    this.literalIndex++
    if (this.literalIndex === this.literalExpected.length) {
      this.scanMode = 'expect'
      this.afterValue()
    }
  }
}

export async function* jsonArrayRecordBatches(
  stream: ReadableStream<Bytes>,
  file: JsonArrayStreamFile,
  counter: { count: number },
  signal: AbortSignal,
): AsyncGenerator<unknown[]> {
  const parser = new JsonArrayParser(file, counter)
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
