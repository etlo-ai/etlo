import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { DEFAULT_CONNECTOR_TEST_LIMITS } from '../../connector-process/limits.ts'
import { TOOL_TIMEOUT_MS } from './answer.ts'
import { PINNED_CLIS } from './manifest.ts'

interface SdkPackage {
  claudeCodeVersion: string
}

interface SdkManifest {
  version: string
  platforms: Record<string, { binary: string; checksum: string; size: number }>
}

async function claudeAgentSdk() {
  const folder = dirname(Bun.resolveSync('@anthropic-ai/claude-agent-sdk', import.meta.dir))
  const pkg = (await Bun.file(join(folder, 'package.json')).json()) as SdkPackage
  const manifest = (await Bun.file(join(folder, 'manifest.json')).json()) as SdkManifest
  return { pkg, manifest }
}

test('the pinned Claude Code is the version the installed Claude Agent SDK was released with', async () => {
  const { pkg } = await claudeAgentSdk()

  expect(PINNED_CLIS.claude?.version).toBe(pkg.claudeCodeVersion)
  expect(PINNED_CLIS.claude?.oldestUsable).toBe(pkg.claudeCodeVersion)
})

test("each pinned Claude Code build is the one the Claude Agent SDK's manifest lists for its platform", async () => {
  const { manifest } = await claudeAgentSdk()
  const builds = Object.entries(PINNED_CLIS.claude?.builds ?? {})

  expect(builds.length).toBeGreaterThan(0)
  for (const [platform, build] of builds) {
    const listed = manifest.platforms[platform]
    expect({
      platform,
      url: build?.url,
      sha256: build?.sha256,
      size: build?.size,
      executable: build?.executable,
    }).toEqual({
      platform,
      url: `https://downloads.claude.ai/claude-code-releases/${manifest.version}/${platform}/${listed?.binary}`,
      sha256: listed?.checksum,
      size: listed?.size,
      executable: listed?.binary,
    })
  }
})

test("a CLI waits on one of Etlo's tools longer than a connector test may run, as the test's progress doesn't extend the wait", () => {
  expect(TOOL_TIMEOUT_MS).toBeGreaterThan(DEFAULT_CONNECTOR_TEST_LIMITS.testTimeMs)
})
