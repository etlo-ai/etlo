import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, GRADIENT_STOPS, type Theme, type ThemeAppearance } from '@etlo/theme'
import fc from 'fast-check'
import {
  activeVariant,
  CLOSED,
  nameProblem,
  previewOf,
  themeEditorReducer,
  type ExistingThemes,
  type ThemeEditorEvent,
  type ThemeEditorState,
} from './theme-editor-reducer.ts'

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj
  Object.freeze(obj)
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    deepFreeze((obj as Record<string, unknown>)[key])
  }
  return obj
}

const sampleBuiltIn: Theme = BUILT_IN_THEMES[0]!
const sampleCustom: Theme = { ...sampleBuiltIn, id: 'custom-one', name: 'Custom One' }
const sampleExisting: ExistingThemes = {
  themes: [...BUILT_IN_THEMES, sampleCustom],
  folders: ['custom-one'],
}
const sampleDrawn = { light: sampleBuiltIn.id, dark: sampleBuiltIn.id }

interface ThemeReal {
  state: ThemeEditorState
}

function assertThemeInvariants(state: ThemeEditorState) {
  if (state.status === 'closed') return
  const variant = activeVariant(state.drafting)
  const contrast = state.drafting.draft.seeds.contrast
  if (contrast !== undefined) {
    expect(Number.isFinite(contrast) && contrast >= 0 && contrast <= 100).toBe(true)
  }
  const radius = state.drafting.draft.radius
  if (radius !== undefined) expect(Number.isFinite(radius)).toBe(true)

  if (variant.backdrop) {
    expect(Number.isFinite(variant.backdrop.blur)).toBe(true)
    expect(Number.isFinite(variant.backdrop.tint)).toBe(true)
    if (variant.backdrop.gradient) {
      const { angle, stops } = variant.backdrop.gradient
      expect(Number.isFinite(angle) && angle >= 0 && angle <= 360).toBe(true)
      expect(stops.length >= GRADIENT_STOPS.min && stops.length <= GRADIENT_STOPS.max).toBe(true)
      for (let i = 0; i < stops.length; i++) {
        const at = stops[i]!.at
        expect(Number.isFinite(at) && at >= 0 && at <= 100).toBe(true)
        if (i > 0) expect(at).toBeGreaterThanOrEqual(stops[i - 1]!.at)
      }
    }
  }
  previewOf(state)
  nameProblem(state.drafting)
}

function makeThemeCommands(): fc.Arbitrary<fc.Command<object, ThemeReal>>[] {
  const numArb = fc.double({ min: -200, max: 500, noNaN: true, noDefaultInfinity: true })
  const dispatch = (real: ThemeReal, event: ThemeEditorEvent) => {
    const prev = deepFreeze(structuredClone(real.state))
    const next = themeEditorReducer(prev, event)
    real.state = next
    assertThemeInvariants(next)
  }

  return [
    fc
      .record({ builtIn: fc.boolean(), appearance: fc.constantFrom<ThemeAppearance>('light', 'dark') })
      .map(({ builtIn, appearance }) => ({
        check: () => true,
        run: (_m: object, r: ThemeReal) =>
          dispatch(r, {
            type: 'edit-asked',
            theme: builtIn ? sampleBuiltIn : sampleCustom,
            appearance,
            drawn: sampleDrawn,
            existing: sampleExisting,
          }),
        toString: () => `edit-asked(${appearance})`,
      })),
    fc.constantFrom<ThemeAppearance>('light', 'dark').map((appearance) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) =>
        dispatch(r, {
          type: 'new-asked',
          from: sampleBuiltIn,
          appearance,
          drawn: sampleDrawn,
          existing: sampleExisting,
        }),
      toString: () => `new-asked(${appearance})`,
    })),
    numArb.map((contrast) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'contrast-set', contrast }),
      toString: () => `contrast-set(${contrast})`,
    })),
    fc.option(numArb, { nil: undefined }).map((px) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'radius-set', px }),
      toString: () => `radius-set(${px})`,
    })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'backdrop-gradient-chosen' }),
      toString: () => 'backdrop-gradient-chosen()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'backdrop-removed' }),
      toString: () => 'backdrop-removed()',
    }),
    numArb.map((blur) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'backdrop-blur-set', blur }),
      toString: () => `backdrop-blur-set(${blur})`,
    })),
    numArb.map((tint) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'backdrop-tint-set', tint }),
      toString: () => `backdrop-tint-set(${tint})`,
    })),
    numArb.map((angle) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'gradient-angle-set', angle }),
      toString: () => `gradient-angle-set(${angle})`,
    })),
    fc
      .record({ index: fc.integer({ min: -1, max: 6 }), at: fc.option(numArb, { nil: undefined }) })
      .map(({ index, at }) => ({
        check: () => true,
        run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'gradient-stop-set', index, at }),
        toString: () => `gradient-stop-set(${index})`,
      })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'gradient-stop-added' }),
      toString: () => 'gradient-stop-added()',
    }),
    fc.integer({ min: -1, max: 6 }).map((index) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'gradient-stop-removed', index }),
      toString: () => `gradient-stop-removed(${index})`,
    })),
    fc.constantFrom<ThemeAppearance>('light', 'dark').map((variant) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'variant-shown', variant }),
      toString: () => `variant-shown(${variant})`,
    })),
    fc.constantFrom<ThemeAppearance>('light', 'dark').map((variant) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'variant-added', variant }),
      toString: () => `variant-added(${variant})`,
    })),
    fc.constantFrom('My Theme', '', '   ', 'Custom One').map((name) => ({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'named', name }),
      toString: () => `named(${name})`,
    })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'save-asked' }),
      toString: () => 'save-asked()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'saved' }),
      toString: () => 'saved()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'save-failed', message: 'disk full' }),
      toString: () => 'save-failed()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'escape-pressed' }),
      toString: () => 'escape-pressed()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ThemeReal) => dispatch(r, { type: 'cancelled' }),
      toString: () => 'cancelled()',
    }),
  ]
}

describe('theme-editor-reducer stateful PBT', () => {
  test('stateful command sequences preserve immutability and numeric/gradient invariants', () => {
    fc.assert(
      fc.property(fc.commands(makeThemeCommands(), { maxCommands: 30 }), (cmds) => {
        fc.modelRun(() => ({ model: {}, real: { state: CLOSED } }), cmds)
      }),
      { numRuns: 150 },
    )
  })

  test.failing('save-asked rejects NaN numeric slider inputs instead of serializing null', () => {
    let state: ThemeEditorState = themeEditorReducer(CLOSED, {
      type: 'new-asked',
      from: sampleBuiltIn,
      appearance: 'light',
      drawn: sampleDrawn,
      existing: sampleExisting,
    })
    state = themeEditorReducer(state, { type: 'contrast-set', contrast: Number.NaN })
    state = themeEditorReducer(state, { type: 'save-asked' })
    if (state.status === 'saving') {
      expect(JSON.stringify(state.saving)).not.toContain('null')
    }
  })
})
