import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { cleanup } from '../../src/testing/harness.ts'
import { setUpModel } from './agent-model.ts'
import { type Arguments, parseArguments } from './arguments.ts'
import {
  everyRunPassed,
  reportLines,
  resultFile,
  resultFileOf,
  resultFiles,
  runOf,
  type ScenarioRuns,
} from './report.ts'
import { ScenarioRunner } from './run-scenario.ts'
import type { Scenario } from './scenario.ts'
import { betterFiltersScenarios } from './scenarios/better-filters.ts'
import { connectorFormatScenarios } from './scenarios/connector-format.ts'
import { connectorTaskScenarios } from './scenarios/connector-tasks.ts'
import { dashboardReliabilityScenarios } from './scenarios/dashboard-reliability.ts'
import { dynamicSchemasScenarios } from './scenarios/dynamic-schemas.ts'
import { fastDuckdbSqlScenarios } from './scenarios/fast-duckdb-sql.ts'
import { metricsProjectContextScenarios } from './scenarios/metrics-project-context.ts'
import { modelChecksLineageScenarios } from './scenarios/model-checks-lineage.ts'
import { sqlLinterOptimizationScenarios } from './scenarios/sql-linter-optimization.ts'

const SCENARIOS: Scenario[] = [
  ...connectorFormatScenarios,
  ...connectorTaskScenarios,
  ...dynamicSchemasScenarios,
  ...modelChecksLineageScenarios,
  ...fastDuckdbSqlScenarios,
  ...metricsProjectContextScenarios,
  ...dashboardReliabilityScenarios,
  ...betterFiltersScenarios,
  ...sqlLinterOptimizationScenarios,
]

const USAGE = `bun run agent:scenarios [--provider claude|codex] [--only <name…>] [--repeat <n>] [--out <dir>]

Runs the in-app agent on each scenario's prompt with a real model, against a fake API on this machine, and reports
which of the scenario's checks held. It spends tokens: with --provider claude (default) on ANTHROPIC_API_KEY when set
or Claude Code sign-in; with --provider codex on OPENAI_API_KEY when set or ChatGPT/Codex sign-in.
docs/agents/agent-scenarios.md says when to run it and how to read the report.

  --provider <p>  model provider: claude (default) or codex
  --only <name…>  run these scenarios only
  --repeat <n>    run each scenario n times and report how many runs passed (default 1)
  --out <dir>     keep the results in this folder (default: a new temporary folder)

Scenarios:
${SCENARIOS.map((scenario) => `  ${scenario.name.padEnd(28)} ${scenario.about}`).join('\n')}`

async function resultsFolder(args: Extract<Arguments, { kind: 'run' }>) {
  if (args.out.kind === 'temporary') return mkdtemp(join(tmpdir(), 'etlo-agent-scenarios-'))
  const dir = resolve(args.out.dir)
  await mkdir(dir, { recursive: true })
  return dir
}

async function main() {
  const args = parseArguments(
    process.argv.slice(2),
    SCENARIOS.map((scenario) => scenario.name),
  )
  if (args.kind === 'help') {
    console.log(USAGE)
    return 0
  }
  if (args.kind === 'refused') {
    console.error(args.message)
    return 2
  }
  const setup = await setUpModel({
    provider: args.provider,
    apiKey: process.env.ANTHROPIC_API_KEY,
    openaiApiKey: process.env.OPENAI_API_KEY,
    cliDir: process.env.ETLO_AGENT_SCENARIOS_CLI,
    progress: (line) => console.log(line),
  })
  if (setup.kind === 'refused') {
    console.error(setup.message)
    return 1
  }
  const dir = await resultsFolder(args)
  const chosen = SCENARIOS.filter((scenario) => args.scenarios.includes(scenario.name))
  const runner = new ScenarioRunner(setup.model)
  console.log(
    `Running ${chosen.length} scenarios × ${args.repeat} on ${setup.description}; results go to ${dir}\n`,
  )
  const reported: ScenarioRuns[] = []
  let recordedModel: string | undefined
  for (const scenario of chosen) {
    const runs = []
    for (let run = 1; run <= args.repeat; run++) {
      const outcome = await runner.run(scenario)
      recordedModel ??= outcome.model
      const file = resultFile(dir, scenario.name, run, args.repeat)
      const judged = runOf(scenario, outcome)
      await writeFile(file, `${JSON.stringify(resultFileOf(outcome, judged), null, 2)}\n`)
      runs.push(judged)
      const [line] = reportLines([{ scenario: scenario.name, resultFiles: file, runs: [judged] }])
      console.log(args.repeat === 1 ? line : `${line}  (run ${run} of ${args.repeat})`)
    }
    reported.push({
      scenario: scenario.name,
      resultFiles: resultFiles(dir, scenario.name, args.repeat),
      runs,
    })
  }
  const report = reportLines(reported, {
    provider: args.provider,
    model: recordedModel,
    description: setup.description,
  }).join('\n')
  await writeFile(join(dir, 'report.txt'), `${report}\n`)
  console.log(`\n${report}\nThe report is also in ${join(dir, 'report.txt')}.`)
  return everyRunPassed(reported) ? 0 : 1
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void cleanup().finally(() => process.exit(130))
  })
}
process.exit(await main())
