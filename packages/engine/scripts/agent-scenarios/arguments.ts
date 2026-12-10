type ResultsFolder = { kind: 'temporary' } | { kind: 'kept'; dir: string }

export type ScenarioProvider = 'claude' | 'codex'

export type Arguments =
  | { kind: 'run'; scenarios: string[]; repeat: number; out: ResultsFolder; provider: ScenarioProvider }
  | { kind: 'help' }
  | { kind: 'refused'; message: string }

class Refusal extends Error {}

const isOption = (token: string | undefined) => token?.startsWith('--') ?? false

function repeatCount(token: string | undefined) {
  const said = token === undefined || isOption(token) ? 'nothing was given' : `"${token}" isn't one`
  const count = Number(token)
  if (token !== undefined && Number.isInteger(count) && count >= 1) return count
  throw new Refusal(`--repeat takes a whole number of runs, 1 or more; ${said}.`)
}

function providerChoice(token: string | undefined): ScenarioProvider {
  if (token === 'claude' || token === 'codex') return token
  const said = token === undefined || isOption(token) ? 'nothing was given' : `"${token}" isn't one`
  throw new Refusal(`--provider takes claude or codex; ${said}.`)
}

interface ParsedOptions {
  only: string[] | null
  repeat: number
  out: ResultsFolder
  provider: ScenarioProvider
}

function parseOnly(argv: string[], index: number, listed: string): { picked: string[]; cursor: number } {
  const picked: string[] = []
  let cursor = index
  for (;;) {
    const next = argv[cursor + 1]
    if (next === undefined || isOption(next)) break
    picked.push(next)
    cursor++
  }
  if (picked.length === 0) throw new Refusal(`--only takes one or more scenario names: ${listed}.`)
  return { picked, cursor }
}

function parseOption(argv: string[], index: number, listed: string, state: ParsedOptions): number {
  const token = argv[index]
  if (token === '--repeat') {
    state.repeat = repeatCount(argv[index + 1])
    return index + 1
  }
  if (token === '--provider') {
    state.provider = providerChoice(argv[index + 1])
    return index + 1
  }
  if (token === '--out') {
    const dir = argv[index + 1]
    if (dir === undefined || isOption(dir)) {
      throw new Refusal('--out takes the folder to keep the results in.')
    }
    state.out = { kind: 'kept', dir }
    return index + 1
  }
  if (token === '--only') {
    const { picked, cursor } = parseOnly(argv, index, listed)
    state.only = picked
    return cursor
  }
  throw new Refusal(`Unknown argument "${token}". Run with --help for the options.`)
}

export function parseArguments(argv: string[], names: string[]): Arguments {
  const listed = names.join(', ')
  const state: ParsedOptions = { only: null, repeat: 1, out: { kind: 'temporary' }, provider: 'claude' }
  try {
    for (let index = 0; index < argv.length; index++) {
      if (argv[index] === '--help') return { kind: 'help' }
      index = parseOption(argv, index, listed, state)
    }
  } catch (error) {
    if (error instanceof Refusal) return { kind: 'refused', message: error.message }
    throw error
  }
  const unknown = state.only?.find((name) => !names.includes(name))
  if (unknown !== undefined) {
    return { kind: 'refused', message: `There is no scenario "${unknown}". The scenarios are: ${listed}.` }
  }
  const { only } = state
  const scenarios = only === null ? names : names.filter((name) => only.includes(name))
  return { kind: 'run', scenarios, repeat: state.repeat, out: state.out, provider: state.provider }
}
