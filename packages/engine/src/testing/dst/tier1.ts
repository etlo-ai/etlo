import {
  scenarioClockSkew,
  scenarioFailpointCrashMatrix,
  scenarioWapIncrementalRestart,
} from './adversarial-models.ts'
import {
  scenarioModeSwitches,
  scenarioSchemaDriftAllModes,
  scenarioSourceSyncCrashResume,
} from './adversarial-sync.ts'

export interface ScenarioResult {
  name: string
  seed: number
  passed: boolean
  durationMs: number
  error?: string
}

const TIER1_SCENARIOS: Readonly<Record<string, (seed: number) => Promise<void>>> = {
  schema_drift_all_modes: scenarioSchemaDriftAllModes,
  mode_switches: scenarioModeSwitches,
  wap_incremental_restart: scenarioWapIncrementalRestart,
  clock_skew: scenarioClockSkew,
  source_sync_crash_resume: scenarioSourceSyncCrashResume,
  failpoint_crash_matrix: scenarioFailpointCrashMatrix,
}

export async function runTier1Suite(seed: number, onlyScenario?: string): Promise<ScenarioResult[]> {
  const entries = onlyScenario
    ? Object.entries(TIER1_SCENARIOS).filter(([name]) => name === onlyScenario)
    : Object.entries(TIER1_SCENARIOS)
  if (onlyScenario && entries.length === 0) {
    throw new Error(
      `Unknown Tier-1 scenario "${onlyScenario}". Valid scenarios: ${Object.keys(TIER1_SCENARIOS).join(', ')}`,
    )
  }
  const results: ScenarioResult[] = []
  for (const [name, run] of entries) {
    const started = performance.now()
    try {
      await run(seed)
      results.push({ name, seed, passed: true, durationMs: Math.round(performance.now() - started) })
    } catch (error) {
      results.push({
        name,
        seed,
        passed: false,
        durationMs: Math.round(performance.now() - started),
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return results
}
