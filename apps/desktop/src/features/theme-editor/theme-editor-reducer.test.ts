import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, COLOR_ROLES, STOCK_THEME, type Theme } from '@etlo/theme'
import {
  CLOSED,
  previewOf,
  themeEditorReducer,
  type ExistingThemes,
  type ThemeEditorEvent,
  type ThemeEditorState,
} from './theme-editor-reducer'
import { editorView, whyAdjusted } from './theme-editor-view'
import { assertThemeEditorInvariants, reduceAndCheck } from '~/testing/reducer-invariants'

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!

const PAPER: Theme = {
  ...CLAY,
  id: 'paper',
  name: 'Paper',
  seeds: { accent: '#336699', contrast: 50 },
  light: { seeds: { background: '#f5f2ea' }, colors: { card: '#ffffff' } },
  dark: undefined,
}

const EXISTING: ExistingThemes = {
  themes: [...BUILT_IN_THEMES, PAPER, { ...CLAY, id: 'clay-copy', name: 'Clay copy' }],
  folders: ['paper', 'clay-copy', 'broken'],
}

const step = reduceAndCheck(themeEditorReducer, assertThemeEditorInvariants)

function run(...events: ThemeEditorEvent[]): ThemeEditorState {
  return events.reduce(step, CLOSED)
}

const CLAY_DRAWN = { light: 'clay', dark: 'clay' }

const editClay: ThemeEditorEvent = {
  type: 'edit-asked',
  theme: CLAY,
  appearance: 'light',
  drawn: CLAY_DRAWN,
  existing: EXISTING,
}
const editPaper: ThemeEditorEvent = {
  type: 'edit-asked',
  theme: PAPER,
  appearance: 'dark',
  drawn: { light: 'paper', dark: 'etlo' },
  existing: EXISTING,
}
const newTheme: ThemeEditorEvent = {
  type: 'new-asked',
  from: CLAY,
  appearance: 'dark',
  drawn: CLAY_DRAWN,
  existing: EXISTING,
}

function saved(state: ThemeEditorState) {
  if (state.status !== 'saving') throw new Error(`Not saving but ${state.status}`)
  return state.saving
}

function picked(state: ThemeEditorState) {
  if (state.status !== 'saving') throw new Error(`Not saving but ${state.status}`)
  return state.picks
}

describe('opening the editor', () => {
  test('editing a theme draws it in the variant on screen', () => {
    const state = run(editClay)

    expect(previewOf(state)).toEqual({ theme: CLAY, appearance: 'light' })
    expect(editorView(state)?.variant).toBe('light')
  })

  test('a theme without the variant on screen is edited in the one it has', () => {
    const state = run(editPaper)

    expect(previewOf(state)?.appearance).toBe('light')
    expect(editorView(state)?.missing).toBe('dark')
  })

  test('a built-in theme is edited as a copy under a name of its own', () => {
    const view = editorView(run(editClay))!

    expect(view.name).toBe('Clay copy 2')
    expect(view.copyOf).toBe('Clay')
  })

  test('a new theme starts from the seeds of the theme drawn, in both variants, nothing set by hand', () => {
    const state = run({ ...newTheme, from: STOCK_THEME })
    const view = editorView(state)!

    expect(view.name).toBe('New theme')
    expect(view.variant).toBe('dark')
    expect(view.copyOf).toBeUndefined()
    const draft = previewOf(state)!.theme
    expect(draft.light!.colors).toEqual({})
    expect(draft.dark!.colors).toEqual({})
    expect(draft.dark!.seeds.background).toBe(STOCK_THEME.dark!.seeds.background)
  })

  test('a new theme has one accent for both variants: the one on screen', () => {
    const draft = previewOf(run({ ...newTheme, from: STOCK_THEME }))!.theme

    expect(draft.seeds.accent).toBe(STOCK_THEME.dark!.seeds.accent!)
    expect(draft.light!.seeds.accent).toBeUndefined()
    expect(draft.dark!.seeds.accent).toBeUndefined()
  })

  test('nothing is previewed while the editor is closed', () => {
    expect(previewOf(CLOSED)).toBeUndefined()
    expect(editorView(CLOSED)).toBeUndefined()
  })
})

describe('changing the seeds', () => {
  test('the background is the variant’s own', () => {
    const draft = previewOf(run(editClay, { type: 'seed-set', seed: 'background', color: '#eeeeff' }))!.theme

    expect(draft.light!.seeds.background).toBe('#eeeeff')
    expect(draft.dark!.seeds.background).toBe(CLAY.dark!.seeds.background)
  })

  test('the accent is the theme’s, unless the variant has one of its own', () => {
    const light = run(editClay, { type: 'seed-set', seed: 'accent', color: '#112233' })
    expect(previewOf(light)!.theme.seeds.accent).toBe('#112233')
    expect(editorView(light)!.seeds.ownAccent).toBe(false)

    const dark = run(
      editClay,
      { type: 'variant-shown', variant: 'dark' },
      { type: 'seed-set', seed: 'accent', color: '#445566' },
    )
    expect(previewOf(dark)!.theme.dark!.seeds.accent).toBe('#445566')
    expect(previewOf(dark)!.theme.seeds.accent).toBe(CLAY.seeds.accent)
    expect(editorView(dark)!.seeds).toMatchObject({ accent: '#445566', ownAccent: true })
  })

  test('an accent of its own can be given to a variant and taken back', () => {
    const own = run(editClay, { type: 'own-accent-set', own: true })
    expect(previewOf(own)!.theme.light!.seeds.accent).toBe(CLAY.seeds.accent)

    const shared = run(
      editClay,
      { type: 'variant-shown', variant: 'dark' },
      { type: 'own-accent-set', own: false },
    )
    expect(previewOf(shared)!.theme.dark!.seeds.accent).toBeUndefined()
    expect(editorView(shared)!.seeds.accent).toBe(CLAY.seeds.accent)
  })

  test('the contrast is a whole number from 0 to 100', () => {
    const contrast = (value: number) =>
      previewOf(run(editClay, { type: 'contrast-set', contrast: value }))!.theme.seeds.contrast
    expect(contrast(72.4)).toBe(72)
    expect(contrast(140)).toBe(100)
    expect(contrast(-3)).toBe(0)
  })

  test('colors set by hand are counted, and can be handed back to the seeds', () => {
    const state = run(editPaper)
    expect(editorView(state)!.handSet).toBe(1)

    const dropped = run(editPaper, { type: 'hand-set-dropped' })
    expect(editorView(dropped)!.handSet).toBe(0)
    expect(previewOf(dropped)!.theme.light!.colors).toEqual({})
  })
})

describe('the variant being edited', () => {
  test('switching it switches the appearance drawn', () => {
    const state = run(editClay, { type: 'variant-shown', variant: 'dark' })

    expect(previewOf(state)?.appearance).toBe('dark')
  })

  test('a variant the theme lacks can’t be shown, only added', () => {
    expect(previewOf(run(editPaper, { type: 'variant-shown', variant: 'dark' }))?.appearance).toBe('light')

    const added = run(editPaper, { type: 'variant-added', variant: 'dark' })
    expect(previewOf(added)?.appearance).toBe('dark')
    expect(previewOf(added)!.theme.dark).toBeDefined()
    expect(editorView(added)!.missing).toBeUndefined()
  })
})

describe('the name', () => {
  test('is the one typed, without spaces at either end', () => {
    expect(editorView(run(editPaper, { type: 'named', name: '  Newsprint ' }))!.name).toBe('  Newsprint ')
    const state = run(editPaper, { type: 'named', name: '  Newsprint ' }, { type: 'save-asked' })
    expect(saved(state).name).toBe('Newsprint')
  })

  test('another theme’s name, or none, can’t be saved, and says why', () => {
    for (const name of ['clay', '   ', 'Clay copy']) {
      const state = run(editClay, { type: 'named', name })
      expect(editorView(state)!.nameProblem).toBeDefined()
      expect(run(editClay, { type: 'named', name }, { type: 'save-asked' }).status).toBe('editing')
    }
  })

  test('a theme of one’s own keeps its own name', () => {
    expect(editorView(run(editPaper))!.nameProblem).toBeUndefined()
  })
})

describe('saving', () => {
  test('a theme of one’s own is saved over itself', () => {
    const state = run(
      editPaper,
      { type: 'seed-set', seed: 'background', color: '#ffffff' },
      { type: 'save-asked' },
    )

    expect(saved(state).id).toBe('paper')
    expect(saved(state).light!.seeds.background).toBe('#ffffff')
  })

  test('a built-in theme is saved as a new theme; the built-in is unchanged', () => {
    const state = run(
      editClay,
      { type: 'seed-set', seed: 'background', color: '#ffffff' },
      { type: 'save-asked' },
    )

    expect(saved(state).id).toBe('clay-copy-2')
    expect(saved(state).name).toBe('Clay copy 2')
    expect(CLAY.light!.seeds.background).toBe('#fbf7f1')
  })

  test('a new theme gets an id from its name that no folder has', () => {
    const named = (name: string) => saved(run(newTheme, { type: 'named', name }, { type: 'save-asked' })).id
    expect(named('Warm Paper!')).toBe('warm-paper')
    expect(named('Broken')).toBe('broken-2')
    expect(named('Etlo 2')).toBe('etlo-2')
    expect(named('日本')).toBe('my-theme')
  })

  test('the saved theme is picked where the theme it came from was drawn', () => {
    expect(picked(run(editClay, { type: 'save-asked' }))).toEqual(['light', 'dark'])
    expect(picked(run(newTheme, { type: 'save-asked' }))).toEqual(['light', 'dark'])
  })

  test('and for the variant edited, but not over another theme picked for the other appearance', () => {
    const otherAtNight = { ...editClay, drawn: { light: 'clay', dark: 'midnight' } }
    const editedAtNight = run(
      otherAtNight,
      { type: 'variant-shown', variant: 'dark' },
      { type: 'save-asked' },
    )
    expect(picked(editedAtNight)).toEqual(['light', 'dark'])
    expect(picked(run(otherAtNight, { type: 'save-asked' }))).toEqual(['light'])

    const added = run(editPaper, { type: 'variant-added', variant: 'dark' }, { type: 'save-asked' })
    expect(picked(added)).toEqual(['light', 'dark'])
  })

  test('the draft stays drawn while it is saved, and the editor closes once it is', () => {
    const saving = run(editPaper, { type: 'save-asked' })
    expect(previewOf(saving)?.theme.id).toBe('paper')

    expect(run(editPaper, { type: 'save-asked' }, { type: 'saved' })).toEqual(CLOSED)
  })

  test('a save that fails keeps the draft and says why', () => {
    const state = run(
      editPaper,
      { type: 'save-asked' },
      { type: 'save-failed', message: 'The disk is full.' },
    )

    expect(state.status).toBe('editing')
    expect(editorView(state)!.error).toBe('The disk is full.')
    expect(previewOf(state)?.theme.id).toBe('paper')
  })

  test('a second Save while one is under way is the same save', () => {
    const once = run(editPaper, { type: 'save-asked' })
    expect(step(once, { type: 'save-asked' })).toBe(once)
  })
})

describe('cancelling', () => {
  test('closes the editor and previews nothing', () => {
    const state = run(editClay, { type: 'seed-set', seed: 'accent', color: '#000000' }, { type: 'cancelled' })

    expect(state).toEqual(CLOSED)
    expect(previewOf(state)).toBeUndefined()
  })

  test('opening another theme while one is edited edits that one', () => {
    expect(editorView(run(editClay, editPaper))!.name).toBe('Paper')
  })
})

function rows(state: ThemeEditorState) {
  const groups = editorView(state)!.allColors.groups
  return new Map(groups.flatMap((group) => group.rows.map((row) => [row.role, row])))
}

describe('all colors', () => {
  test('lists every color role, in a group, with the color drawn now', () => {
    const view = editorView(run(editPaper))!
    const listed = view.allColors.groups.flatMap((group) => group.rows.map((row) => row.role))

    expect([...listed].sort()).toEqual(COLOR_ROLES.map((role) => role.name).sort())
    expect(view.allColors.groups.map((group) => group.title)).toContain('Surfaces')
    expect(rows(run(editPaper)).get('background')).toMatchObject({ drawn: '#f5f2ea', handSet: false })
    expect(rows(run(editPaper)).get('card')).toMatchObject({
      value: '#ffffff',
      drawn: '#ffffff',
      handSet: true,
    })
  })

  test('a role set by hand is set in the variant edited, marked, and drawn exactly as picked when a surface', () => {
    const state = run(editPaper, { type: 'color-set', role: 'sidebar', color: '#123456' })

    expect(previewOf(state)!.theme.light!.colors).toEqual({ card: '#ffffff', sidebar: '#123456' })
    expect(rows(state).get('sidebar')).toMatchObject({ value: '#123456', drawn: '#123456', handSet: true })
    expect(rows(state).get('sidebar')!.adjusted).toBeUndefined()
    expect(editorView(state)!.handSet).toBe(2)
  })

  test('the accent’s fill is drawn exactly as picked too, however its text has to move', () => {
    const state = run(editPaper, { type: 'color-set', role: 'primary', color: '#ffee00' })

    expect(rows(state).get('primary')).toMatchObject({ drawn: '#ffee00', adjusted: undefined })
  })

  test('a reset hands the role back to the seeds and takes it out of what is saved', () => {
    const state = run(
      editPaper,
      { type: 'color-set', role: 'sidebar', color: '#123456' },
      { type: 'color-reset', role: 'card' },
      { type: 'save-asked' },
    )

    expect(saved(state).light!.colors).toEqual({ sidebar: '#123456' })
    expect('card' in saved(state).light!.colors).toBe(false)
    expect(rows(state).get('card')!.handSet).toBe(false)
  })

  test('a surface is not set to a translucent color, nor any role to text that is no color', () => {
    const before = previewOf(run(editPaper))!.theme
    expect(previewOf(run(editPaper, { type: 'color-set', role: 'card', color: '#ffffff80' }))!.theme).toEqual(
      before,
    )
    expect(previewOf(run(editPaper, { type: 'color-set', role: 'border', color: 'red' }))!.theme).toEqual(
      before,
    )

    const hairline = run(editPaper, { type: 'color-set', role: 'border', color: 'oklch(0 0 0 / 10%)' })
    expect(previewOf(hairline)!.theme.light!.colors.border).toBe('oklch(0 0 0 / 10%)')
  })

  test('text that wouldn’t read is drawn shifted, and its row says what was picked, what is drawn and on what', () => {
    const state = run(editPaper, { type: 'color-set', role: 'muted-foreground', color: '#d4d4d4' })
    const row = rows(state).get('muted-foreground')!

    expect(row.value).toBe('#d4d4d4')
    expect(row.drawn).not.toBe('#d4d4d4')
    expect(row.adjusted).toMatchObject({
      picked: '#d4d4d4',
      drawn: row.drawn,
      target: 4.5,
      tooCloseTo: undefined,
    })
    expect(row.adjusted!.reached).toBeGreaterThanOrEqual(4.5)
    expect(row.adjusted!.shortOn).toBe('sidebar-accent')
  })

  test('a worked-out color the solver moved is drawn moved with no badge: the person picked none', () => {
    const row = rows(run(editPaper)).get('success-foreground')!

    expect(row.handSet).toBe(false)
    expect(row.adjusted).toBeUndefined()
  })

  test('changing a seed keeps the roles set by hand and works out the rest again', () => {
    const before = rows(run(editPaper, { type: 'color-set', role: 'sidebar', color: '#123456' }))
    const after = rows(
      run(
        editPaper,
        { type: 'color-set', role: 'sidebar', color: '#123456' },
        { type: 'seed-set', seed: 'background', color: '#1a1a2e' },
      ),
    )

    expect(after.get('sidebar')).toMatchObject({ drawn: '#123456', handSet: true })
    expect(after.get('card')).toMatchObject({ drawn: '#ffffff', handSet: true })
    expect(after.get('background')!.drawn).toBe('#1a1a2e')
    expect(after.get('foreground')!.drawn).not.toBe(before.get('foreground')!.drawn)
    expect(after.get('popover')!.drawn).not.toBe(before.get('popover')!.drawn)
  })

  test('starts folded away, and opens to every group', () => {
    expect(editorView(run(editPaper))!.allColors.open).toBe(false)

    const opened = editorView(run(editPaper, { type: 'all-colors-opened' }))!.allColors
    expect(opened.open).toBe(true)
    expect(opened.groups.map((group) => group.id)).toContain('charts')
    expect(
      editorView(run(editPaper, { type: 'all-colors-opened' }, { type: 'all-colors-closed' }))!.allColors
        .open,
    ).toBe(false)
  })

  test('is filtered by role name, ignoring case and taking a space for a hyphen, leaving out empty groups', () => {
    const filtered = (query: string) =>
      editorView(run(editPaper, { type: 'colors-filtered', query }))!.allColors.groups.map((group) => [
        group.id,
        group.rows.map((row) => row.role),
      ])

    expect(filtered('Muted Fore')).toEqual([['text', ['muted-foreground']]])
    expect(filtered('  chart-g')).toEqual([['charts', ['chart-goal', 'chart-grid']]])
    expect(filtered('no such role')).toEqual([])
    expect(editorView(run(editPaper, { type: 'colors-filtered', query: 'card' }))!.allColors.filter).toBe(
      'card',
    )
  })

  test('opens, folds and filters while a save is in flight, as it changes nothing drafted', () => {
    const saving = run(
      editPaper,
      { type: 'save-asked' },
      { type: 'all-colors-opened' },
      { type: 'colors-filtered', query: 'card' },
    )

    expect(saving.status).toBe('saving')
    expect(editorView(saving)!.allColors).toMatchObject({ open: true, filter: 'card' })
    expect(editorView(step(saving, { type: 'all-colors-closed' }))!.allColors.open).toBe(false)
  })
})

describe('fonts and corner radius', () => {
  test('a font is set by name, and the panel says where it is drawn from', () => {
    const state = run(editPaper, { type: 'font-set', use: 'interface', name: 'Source Serif 4' })

    expect(previewOf(state)!.theme.fonts).toEqual({ interface: 'Source Serif 4' })
    expect(editorView(state)!.fonts.interface).toMatchObject({ named: 'Source Serif 4', from: 'bundled' })
    expect(editorView(state)!.fonts.code.from).toBe('stock')
  })

  test('a font not on this machine is said to be drawn in the stock font', () => {
    const state = run(editPaper, { type: 'font-set', use: 'code', name: 'Comic Code' })

    expect(editorView(state, { installed: () => false })!.fonts.code).toMatchObject({
      named: 'Comic Code',
      from: 'missing',
    })
  })

  test('text that could be more than a font’s name is not set', () => {
    const state = run(editPaper, { type: 'font-set', use: 'interface', name: '"Inter", serif' })

    expect(previewOf(state)!.theme.fonts).toBeUndefined()
  })

  test('a font handed back is the stock one, and leaves no fonts in what is saved', () => {
    const state = run(
      editPaper,
      { type: 'font-set', use: 'interface', name: 'Inter' },
      { type: 'font-set', use: 'interface', name: undefined },
      { type: 'save-asked' },
    )

    expect(saved(state).fonts).toBeUndefined()
  })

  test('the radius is set within its range, and handed back to the stock one', () => {
    const radius = (...events: ThemeEditorEvent[]) => previewOf(run(editPaper, ...events))!.theme.radius

    expect(radius({ type: 'radius-set', px: 4 })).toBe(4)
    expect(radius({ type: 'radius-set', px: 40 })).toBe(16)
    expect(radius({ type: 'radius-set', px: -2 })).toBe(0)
    expect(radius({ type: 'radius-set', px: 4 }, { type: 'radius-set', px: undefined })).toBeUndefined()
    expect(editorView(run(editPaper))!.radius).toEqual({ px: 10, set: false })
    expect(editorView(run(editPaper, { type: 'radius-set', px: 0 }))!.radius).toEqual({
      px: 0,
      set: true,
    })
  })
})

describe('why a color set by hand is drawn otherwise', () => {
  const adjusted = {
    role: 'muted-foreground',
    picked: '#d4d4d4',
    drawn: '#636363',
    target: 4.5,
    reached: 4.55,
    shortOn: 'sidebar-accent',
    tooCloseTo: undefined,
  } as const

  test('names the surface it had to read on and the contrast it is held to', () => {
    expect(whyAdjusted(adjusted)).toBe('Drawn darker to reach 4.5 to 1 on sidebar-accent.')
  })

  test('names the role it had to be told apart from', () => {
    expect(
      whyAdjusted({
        ...adjusted,
        role: 'chart-2',
        drawn: '#e0e0e0',
        shortOn: undefined,
        tooCloseTo: 'chart-1',
      }),
    ).toBe('Drawn lighter to be told apart from chart-1.')
  })

  test('says so when no lightness reaches the contrast, and what it reaches', () => {
    expect(whyAdjusted({ ...adjusted, target: 5.2345, reached: 3.917 })).toBe(
      'Drawn darker to reach 5.2 to 1 on sidebar-accent, which no lightness does: it reaches 3.9 to 1.',
    )
  })
})

describe('find a color', () => {
  const cardClicked: ThemeEditorEvent = {
    type: 'color-found',
    found: [
      { part: 'fill', roles: [{ role: 'card', share: 1 }], sameColor: ['popover'], unmatched: [] },
      { part: 'text', roles: [{ role: 'card-foreground', share: 1 }], sameColor: [], unmatched: [] },
    ],
  }

  test('a draft opens with the picker off and nothing found', () => {
    expect(editorView(run(editPaper))!.find).toEqual({ picking: false, found: undefined })
  })

  test('the picker is turned on and off', () => {
    expect(editorView(run(editPaper, { type: 'find-started' }))!.find.picking).toBe(true)
    expect(editorView(run(editPaper, { type: 'find-started' }, { type: 'find-stopped' }))!.find.picking).toBe(
      false,
    )
  })

  test('Escape leaves the picker and keeps the draft; a second Escape cancels the edit', () => {
    const picking = run(
      editPaper,
      { type: 'seed-set', seed: 'background', color: '#eeeeee' },
      { type: 'find-started' },
    )
    const left = step(picking, { type: 'escape-pressed' })

    expect(editorView(left)!.find.picking).toBe(false)
    expect(previewOf(left)!.theme.light!.seeds.background).toBe('#eeeeee')
    expect(step(left, { type: 'escape-pressed' })).toEqual(CLOSED)
  })

  test('what was found opens All colors unfiltered, marks its roles and leaves the picker on', () => {
    const state = run(
      editPaper,
      { type: 'colors-filtered', query: 'chart' },
      { type: 'find-started' },
      cardClicked,
    )
    const view = editorView(state)!
    const marked = view.allColors.groups.flatMap((group) => group.rows.filter((row) => row.found))

    expect(view.find).toEqual({ picking: true, found: cardClicked.found })
    expect(view.allColors).toMatchObject({ open: true, filter: '' })
    expect(marked.map((row) => row.role)).toEqual(['card', 'card-foreground'])
  })

  test('is taken while a save is in flight, as it changes nothing drafted', () => {
    const saving = run(editPaper, { type: 'save-asked' }, { type: 'find-started' }, cardClicked)

    expect(saving.status).toBe('saving')
    expect(editorView(saving)!.find.picking).toBe(true)
  })
})

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46])
const JPEG_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='

function edited(state: ThemeEditorState) {
  if (state.status === 'closed') throw new Error('Closed')
  return state.drafting.draft[state.drafting.variant]!
}

describe('the backdrop', () => {
  test('a built-in theme’s scene shows as a scene, keeps its tint as it changes, and a gradient replaces it', () => {
    const halftone = BUILT_IN_THEMES.find((theme) => theme.id === 'halftone')!
    const opened = run({ ...editClay, theme: halftone, drawn: { light: 'halftone', dark: 'halftone' } })
    expect(editorView(opened)?.backdrop).toMatchObject({
      kind: 'scene',
      image: undefined,
      gradient: undefined,
    })
    expect(editorView(opened)?.backdrop.sceneImageCss).toStartWith('url("data:image/svg+xml,')
    expect(editorView(opened)?.backdrop.kindsOffered).toEqual(['none', 'image', 'gradient', 'scene'])

    const tinted = step(opened, { type: 'backdrop-tint-set', tint: 90 })
    expect(edited(tinted).backdrop).toEqual({ ...halftone.light!.backdrop!, tint: 90 })

    const replaced = step(tinted, { type: 'backdrop-gradient-chosen' })
    expect(edited(replaced).backdrop?.scene).toBeUndefined()
    expect(editorView(replaced)?.backdrop.kindsOffered).toEqual(['none', 'image', 'gradient'])
    expect(editorView(replaced)?.backdrop.kind).toBe('gradient')
  })

  test('a picked image is taken by its content and named for the variant and its type', () => {
    const state = run(editPaper, { type: 'backdrop-image-picked', bytes: JPEG, url: JPEG_URL })

    expect(edited(state).backdrop).toEqual({ image: 'backdrop-light.jpg', blur: 16, tint: 75 })
    expect(previewOf(state)?.images).toEqual({ 'backdrop-light.jpg': JPEG_URL })
    expect(editorView(state)?.backdrop).toMatchObject({
      kind: 'image',
      blur: 16,
      tint: 75,
      problem: undefined,
    })
  })

  test('a new photo is blurred soft enough to read over, and a new gradient is drawn sharp', () => {
    const photo = run(editPaper, { type: 'backdrop-image-picked', bytes: JPEG, url: JPEG_URL })
    const gradient = run(editPaper, { type: 'backdrop-gradient-chosen' })

    expect(edited(photo).backdrop!.blur).toBeGreaterThan(0)
    expect(edited(gradient).backdrop!.blur).toBe(0)
  })

  test('a file that is no JPEG, PNG or WebP is refused and says so, and the draft keeps what it had', () => {
    const gif = new TextEncoder().encode('GIF89a')
    const state = run(editPaper, {
      type: 'backdrop-image-picked',
      bytes: gif,
      url: 'data:image/gif;base64,R0lG',
    })

    expect(edited(state).backdrop).toBeUndefined()
    expect(editorView(state)?.backdrop.problem).toContain('JPEG, PNG or WebP')
  })

  test('a gradient starts from the variant’s background and accent, and is edited as data', () => {
    let state = run(editPaper, { type: 'backdrop-gradient-chosen' })
    expect(edited(state).backdrop).toEqual({
      gradient: {
        angle: 135,
        stops: [
          { color: '#f5f2ea', at: 0 },
          { color: '#336699', at: 100 },
        ],
      },
      blur: 0,
      tint: 75,
    })

    state = run(
      editPaper,
      { type: 'backdrop-gradient-chosen' },
      { type: 'gradient-angle-set', angle: 400 },
      { type: 'gradient-stop-added' },
      { type: 'gradient-stop-set', index: 1, color: '#ff0000', at: 30 },
      { type: 'gradient-stop-removed', index: 0 },
    )
    expect(edited(state).backdrop?.gradient).toEqual({
      angle: 360,
      stops: [
        { color: '#ff0000', at: 30 },
        { color: '#336699', at: 100 },
      ],
    })
  })

  test('a gradient keeps two stops at least and its stops in order', () => {
    const state = run(
      editPaper,
      { type: 'backdrop-gradient-chosen' },
      { type: 'gradient-stop-removed', index: 0 },
      { type: 'gradient-stop-set', index: 0, at: 100 },
    )
    const stops = edited(state).backdrop!.gradient!.stops
    expect(stops).toHaveLength(2)
    expect(stops.map((stop) => stop.at)).toEqual([100, 100])
  })

  test('blur and tint stay in their ranges: the tint never goes under its floor', () => {
    const state = run(
      editPaper,
      { type: 'backdrop-gradient-chosen' },
      { type: 'backdrop-blur-set', blur: 99 },
      { type: 'backdrop-tint-set', tint: 10 },
    )
    expect(edited(state).backdrop).toMatchObject({ blur: 40, tint: 60 })
  })

  test('the view says when a surface is drawn more opaque than the tint so its text reads', () => {
    const grey = { ...PAPER, light: { seeds: { background: '#8a8a8a' }, colors: {} } }
    const state = run(
      { ...editPaper, theme: grey },
      { type: 'backdrop-gradient-chosen' },
      { type: 'backdrop-tint-set', tint: 60 },
    )
    expect(editorView(state)?.backdrop.opaqueTo).toBeGreaterThan(60)
    expect(
      editorView(run(editPaper, { type: 'backdrop-gradient-chosen' }))?.backdrop.opaqueTo,
    ).toBeUndefined()
  })

  test('removing the backdrop leaves the variant without one', () => {
    const state = run(
      editPaper,
      { type: 'backdrop-image-picked', bytes: JPEG, url: JPEG_URL },
      { type: 'backdrop-removed' },
    )
    expect(edited(state).backdrop).toBeUndefined()
    expect(editorView(state)?.backdrop.kind).toBe('none')
  })

  test('Save hands the store the images picked that the draft still names, and no other', () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
    const state = run(
      editPaper,
      { type: 'backdrop-image-picked', bytes: JPEG, url: JPEG_URL },
      { type: 'backdrop-image-picked', bytes: png, url: 'data:image/png;base64,iVBORw0KGgoB' },
      { type: 'save-asked' },
    )
    expect(saved(state).light?.backdrop?.image).toBe('backdrop-light.png')
    if (state.status !== 'saving') throw new Error('Not saving')
    expect(state.images).toEqual({ 'backdrop-light.png': png })
  })
})

describe('theme CSS', () => {
  const css = '[data-slot="sidebar"] { border-right: 2px solid var(--primary) }'

  test('typed CSS is drawn on the live app with the draft, and saved with it', () => {
    const typed = run(editPaper, { type: 'css-edited', css })
    expect(previewOf(typed)?.theme.css).toBe(css)
    expect(editorView(typed)?.css).toEqual({ text: css, problems: [] })
    expect(saved(step(typed, { type: 'save-asked' })).css).toBe(css)
  })

  test('a theme’s CSS is shown when it is opened', () => {
    const styled = { ...editPaper, theme: { ...PAPER, css } } as ThemeEditorEvent
    expect(editorView(run(styled))?.css.text).toBe(css)
  })

  test('CSS emptied leaves the theme without any', () => {
    const styled = { ...editPaper, theme: { ...PAPER, css } } as ThemeEditorEvent
    const emptied = run(styled, { type: 'css-edited', css: ' \n ' })
    expect(saved(step(emptied, { type: 'save-asked' }))).not.toHaveProperty('css')
    expect(editorView(emptied)?.css.text).toBe(' \n ')
  })

  test('CSS that could load is named under the editor and can’t be saved until it is gone', () => {
    const loading = run(editPaper, { type: 'css-edited', css: 'a { background: url(https://x.test/a.png) }' })
    expect(editorView(loading)?.css.problems).toEqual([expect.stringContaining('url(https://x.test/a.png)')])
    expect(step(loading, { type: 'save-asked' }).status).toBe('editing')
    const fixed = step(loading, { type: 'css-edited', css })
    expect(step(fixed, { type: 'save-asked' }).status).toBe('saving')
  })

  test('the CSS waits while the draft is being saved', () => {
    const saving = run(editPaper, { type: 'save-asked' })
    expect(step(saving, { type: 'css-edited', css })).toBe(saving)
  })
})
