export const OUTPUT_AFTER_EXIT_MS = 1_000

export interface ExitOfTheWriter {
  exited: Promise<unknown>
  afterExitMs: number
}

export async function readUntilExited(
  stream: ReadableStream<Uint8Array>,
  writer: ExitOfTheWriter,
  onChunk: (chunk: Uint8Array) => void,
): Promise<void> {
  const reader = stream.getReader()
  let stillReading = true
  let stop: ReturnType<typeof setTimeout> | undefined
  void writer.exited.then(() => {
    if (stillReading) stop = setTimeout(() => void reader.cancel(), writer.afterExitMs)
  })
  try {
    for (;;) {
      const read = await reader.read()
      if (read.done) return
      onChunk(read.value)
    }
  } finally {
    stillReading = false
    clearTimeout(stop)
  }
}

export async function textUntilExited(
  stream: ReadableStream<Uint8Array>,
  writer: ExitOfTheWriter,
): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  await readUntilExited(stream, writer, (chunk) => {
    text += decoder.decode(chunk, { stream: true })
  })
  return text + decoder.decode()
}
