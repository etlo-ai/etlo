import { describe, expect, test } from 'bun:test'
import { parseArguments } from './arguments.ts'

const names = ['csv-export', 'graphql', 'needs-a-write']

describe('the command’s arguments', () => {
  test('with none, every scenario runs once on claude and the results go to a temporary folder', () => {
    expect(parseArguments([], names)).toEqual({
      kind: 'run',
      scenarios: names,
      repeat: 1,
      out: { kind: 'temporary' },
      provider: 'claude',
    })
  })

  test('--only takes several names, kept in the scenarios’ own order, with --repeat, --out and --provider', () => {
    expect(
      parseArguments(
        [
          '--only',
          'needs-a-write',
          'csv-export',
          '--repeat',
          '3',
          '--out',
          'runs/today',
          '--provider',
          'codex',
        ],
        names,
      ),
    ).toEqual({
      kind: 'run',
      scenarios: ['csv-export', 'needs-a-write'],
      repeat: 3,
      out: { kind: 'kept', dir: 'runs/today' },
      provider: 'codex',
    })
  })

  test('--help asks for the usage', () => {
    expect(parseArguments(['--help'], names)).toEqual({ kind: 'help' })
  })

  test('an unknown scenario is refused with the names there are', () => {
    expect(parseArguments(['--only', 'csv', 'graphql'], names)).toEqual({
      kind: 'refused',
      message: 'There is no scenario "csv". The scenarios are: csv-export, graphql, needs-a-write.',
    })
  })

  test('a count, a provider, a folder or a name left out is refused, as is an unknown option', () => {
    expect(parseArguments(['--repeat', '0'], names)).toEqual({
      kind: 'refused',
      message: '--repeat takes a whole number of runs, 1 or more; "0" isn\'t one.',
    })
    expect(parseArguments(['--repeat'], names)).toEqual({
      kind: 'refused',
      message: '--repeat takes a whole number of runs, 1 or more; nothing was given.',
    })
    expect(parseArguments(['--provider'], names)).toEqual({
      kind: 'refused',
      message: '--provider takes claude or codex; nothing was given.',
    })
    expect(parseArguments(['--provider', 'gemini'], names)).toEqual({
      kind: 'refused',
      message: '--provider takes claude or codex; "gemini" isn\'t one.',
    })
    expect(parseArguments(['--provider', '--only', 'graphql'], names)).toEqual({
      kind: 'refused',
      message: '--provider takes claude or codex; nothing was given.',
    })
    expect(parseArguments(['--out', '--only', 'graphql'], names)).toEqual({
      kind: 'refused',
      message: '--out takes the folder to keep the results in.',
    })
    expect(parseArguments(['--only'], names)).toEqual({
      kind: 'refused',
      message: '--only takes one or more scenario names: csv-export, graphql, needs-a-write.',
    })
    expect(parseArguments(['graphql'], names)).toEqual({
      kind: 'refused',
      message: 'Unknown argument "graphql". Run with --help for the options.',
    })
  })
})
