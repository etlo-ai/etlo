import { expect, test } from 'bun:test'
import { testScopeFor } from './test-scope'

test('markdown and skill metadata yaml files skip tests', () => {
  expect(
    testScopeFor([
      'CODING_STANDARDS.md',
      '.agents/skills/launch-app/agents/openai.yaml',
      '.claude/skills/launch-app/agents/openai.yaml',
    ]),
  ).toEqual({ kind: 'none' })
})

test('source changes use changed-graph selection and include non-import scanner tests', () => {
  expect(testScopeFor(['packages/engine/src/engine.ts', 'packages/connectors/src/csv.ts'])).toEqual({
    kind: 'changed',
    extraTargets: [],
  })
  expect(testScopeFor(['apps/desktop/src/features/settings/agent-section.tsx', '.oxlintrc.json'])).toEqual({
    kind: 'changed',
    extraTargets: ['apps/desktop/src/styles/colors.test.ts', 'tooling'],
  })
  expect(testScopeFor(['apps/desktop/src/styles/app.css'])).toEqual({
    kind: 'changed',
    extraTargets: ['apps/desktop/src/styles/colors.test.ts'],
  })
  expect(testScopeFor(['packages/engine/src/agent/sign-ins/cli.ts'])).toEqual({
    kind: 'changed',
    extraTargets: ['packages/engine/src/agent/sign-ins/sign-ins.test.ts'],
  })
})

test('manifests, configs, hooks, test infrastructure, and runtime assets fall back to the full suite', () => {
  expect(testScopeFor(['apps/desktop/src/App.tsx', 'package.json'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['packages/engine/package.json'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['packages/theme/tsconfig.test.json'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['bun.lock'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['patches/pg-copy-streams@7.0.0.patch'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['.claude/hooks/format-edited.sh'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['scripts/test.ts'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['packages/engine/src/testing/connector-entry.ts'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['packages/engine/src/connector-side/connector-process.ts'])).toEqual({ kind: 'all' })
  expect(testScopeFor(['packages/connector-sdk/src/fixtures/spacex.json'])).toEqual({ kind: 'all' })
})
