import { expect, test } from 'bun:test'
import { connectorMemoryLimit, memoryReader } from './process-memory.ts'

const GiB = 1024 ** 3
const MiB = 1024 ** 2

const HOARDER =
  'const h = []; for (let i = 0; i < 200; i++) h.push(new Uint8Array(1024 * 1024).fill(1)); globalThis.h = h; ' +
  "console.log('ready'); setInterval(() => {}, 1000)"

test("the reader finds what a process holds, and null once it's gone", async () => {
  const read = memoryReader()
  if (!read) return // Windows: no reader, and no limit.
  const child = Bun.spawn([process.execPath, '-e', HOARDER], { stdout: 'pipe', stderr: 'ignore' })
  try {
    const first = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(first.value)).toStartWith('ready')
    const held = read(child.pid)
    expect(held).toBeGreaterThan(200 * MiB)
    expect(held).toBeLessThan(GiB)
  } finally {
    child.kill()
  }
  await child.exited
  expect(read(child.pid)).toBeNull()
})

test("a container capped below twice the limit lowers a connector's limit to half its cap", () => {
  expect(connectorMemoryLimit(2 * GiB, '1073741824\n')).toBe(GiB / 2)
  expect(connectorMemoryLimit(2 * GiB, `${3 * GiB}\n`)).toBe(1.5 * GiB)
})

test('a container with room for the limit, or no cap at all, leaves it as configured', () => {
  expect(connectorMemoryLimit(2 * GiB, `${8 * GiB}\n`)).toBe(2 * GiB)
  // Linux: cgroup v2 writes "max" for no cap, and v1 2^63 rounded down to a page.
  expect(connectorMemoryLimit(2 * GiB, 'max\n')).toBe(2 * GiB)
  expect(connectorMemoryLimit(2 * GiB, '9223372036854771712\n')).toBe(2 * GiB)
  expect(connectorMemoryLimit(2 * GiB, null)).toBe(2 * GiB)
})
