export interface ConnectorLimits {
  graceMs: number
  memoryBytes: number
  memoryCheckEveryMs: number
}

const DEFAULT_CONNECTOR_LIMITS: ConnectorLimits = {
  graceMs: 5_000,
  memoryBytes: 2 * 1024 ** 3,
  memoryCheckEveryMs: 200,
}

export function connectorLimits(overrides: Partial<ConnectorLimits> = {}): ConnectorLimits {
  return {
    graceMs: overrides.graceMs ?? DEFAULT_CONNECTOR_LIMITS.graceMs,
    memoryBytes: overrides.memoryBytes ?? DEFAULT_CONNECTOR_LIMITS.memoryBytes,
    memoryCheckEveryMs: overrides.memoryCheckEveryMs ?? DEFAULT_CONNECTOR_LIMITS.memoryCheckEveryMs,
  }
}

export interface ConnectorTestLimits {
  testTimeMs: number
}

export const DEFAULT_CONNECTOR_TEST_LIMITS: ConnectorTestLimits = {
  testTimeMs: 3 * 60_000,
}
