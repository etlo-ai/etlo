import { dlopen, FFIType, ptr } from 'bun:ffi'
import { readFileSync } from 'node:fs'

export type MemoryReader = (pid: number) => number | null

// macOS: the resident size leaves out memory the system has compressed; the physical footprint, what Activity Monitor shows, counts it.
export function memoryReader(): MemoryReader | null {
  if (process.platform === 'darwin') return physicalFootprintReader() ?? psResidentSize
  if (process.platform === 'linux') return residentSize
  return null
}

// macOS: proc_pid_rusage's flavor 0 is rusage_info_v0, the oldest layout, which every macOS answers.
const RUSAGE_INFO_V0 = 0
// macOS: rusage_info_v0 is a 16-byte uuid, then ten 64-bit counters.
const RUSAGE_INFO_V0_WORDS = 12
// macOS: ri_phys_footprint is the eighth counter, after the uuid and seven others.
const PHYS_FOOTPRINT_WORD = 9

function physicalFootprintReader(): MemoryReader | null {
  let rusage: (pid: number, flavor: number, info: number) => number
  try {
    const libproc = dlopen('/usr/lib/libproc.dylib', {
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    })
    rusage = libproc.symbols.proc_pid_rusage
  } catch {
    return null
  }
  const info = new BigUint64Array(RUSAGE_INFO_V0_WORDS)
  if (rusage(process.pid, RUSAGE_INFO_V0, ptr(info)) !== 0) return null
  return (pid) => (rusage(pid, RUSAGE_INFO_V0, ptr(info)) === 0 ? Number(info[PHYS_FOOTPRINT_WORD]) : null)
}

const CONTAINER_SHARE = 0.5

// Linux: an uncapped cgroup's limit file holds "max" (v2), or 2^63 rounded down to a page (v1), past a safe integer.
export function connectorMemoryLimit(configured: number, cap: string | null) {
  if (cap === null) return configured
  const bytes = Number(cap.trim())
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return configured
  return Math.min(configured, Math.floor(bytes * CONTAINER_SHARE))
}

// Linux: cgroup v2's limit file, then v1's, where a container mounts them.
const CGROUP_MEMORY_FILES = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']

// Linux: cgroup v2's root has no memory.max, so a process outside a container finds no cap.
export function cgroupMemoryCap() {
  if (process.platform !== 'linux') return null
  for (const file of CGROUP_MEMORY_FILES) {
    try {
      return readFileSync(file, 'utf8')
    } catch {}
  }
  return null
}

function psResidentSize(pid: number) {
  const listed = Bun.spawnSync(['ps', '-o', 'rss=', '-p', String(pid)])
  const text = listed.stdout.toString().trim()
  if (!listed.success || text === '') return null
  const kib = Number(text)
  if (!Number.isFinite(kib)) return null
  return kib * 1024
}

// Linux: a zombie's /proc status has no VmRSS line.
function residentSize(pid: number) {
  let status: string
  try {
    status = readFileSync(`/proc/${pid}/status`, 'utf8')
  } catch {
    return null
  }
  const match = /^VmRSS:\s+(\d+) kB$/m.exec(status)
  if (!match) return null
  return Number(match[1]) * 1024
}
