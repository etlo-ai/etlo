import type { Theme } from '@etlo/theme'
import type { KeepUndo, ThemeKeep } from '~/lib/desktop'
import type { ThemeOffer } from '~/lib/engine'

interface KeptBefore {
  light: string | undefined
  dark: string | undefined
  receipt: ThemeKeep['receipt']
}

type ThemeCardDecision = { kind: 'kept'; before: KeptBefore } | { kind: 'undone'; stayed: KeepUndo['stayed'] }

export interface ThemeCardsState {
  preview: { card: string; theme: Theme } | undefined
  decisions: Record<string, ThemeCardDecision>
  arrived: string[]
  lastKept: string | undefined
}

export const NO_THEME_CARDS: ThemeCardsState = {
  preview: undefined,
  decisions: {},
  arrived: [],
  lastKept: undefined,
}

export type ThemeCardEvent =
  | { type: 'arrived-live'; card: string; theme: Theme }
  | { type: 'applied'; card: string; theme: Theme }
  | { type: 'kept'; card: string; before: KeptBefore }
  | { type: 'undone'; card: string; stayed: KeepUndo['stayed'] }

export function themeCardsReducer(state: ThemeCardsState, event: ThemeCardEvent): ThemeCardsState {
  switch (event.type) {
    case 'arrived-live': {
      if (state.arrived.includes(event.card)) return state
      const preview = { card: event.card, theme: event.theme }
      return { ...state, preview, arrived: [...state.arrived, event.card] }
    }
    case 'applied': {
      const { [event.card]: _decided, ...decisions } = state.decisions
      return { ...state, preview: { card: event.card, theme: event.theme }, decisions }
    }
    case 'kept':
      return {
        ...state,
        preview: state.preview?.card === event.card ? undefined : state.preview,
        decisions: { ...state.decisions, [event.card]: { kind: 'kept', before: event.before } },
        lastKept: event.card,
      }
    case 'undone':
      return {
        ...state,
        preview: state.preview?.card === event.card ? undefined : state.preview,
        decisions: { ...state.decisions, [event.card]: { kind: 'undone', stayed: event.stayed } },
        lastKept: state.lastKept === event.card ? undefined : state.lastKept,
      }
  }
}

type ThemeCardAction = 'keep' | 'undo' | 'apply'

export type ThemeCardView =
  | { state: 'previewing'; actions: ThemeCardAction[] }
  | { state: 'kept'; actions: ThemeCardAction[] }
  | { state: 'undone'; actions: ThemeCardAction[]; note: string | undefined }
  | { state: 'older'; actions: ThemeCardAction[] }
  | { state: 'refused'; problems: string[] }

export interface ThemeCardPage {
  keeps: boolean
}

export function themeCardView(
  state: ThemeCardsState,
  card: string,
  output: ThemeOffer,
  page: ThemeCardPage,
): ThemeCardView {
  if (!output.proposed) {
    return { state: 'refused', problems: output.problems.map((problem) => problem.message) }
  }
  if (!page.keeps) return { state: 'older', actions: [] }
  if (state.preview?.card === card) return { state: 'previewing', actions: ['keep', 'undo'] }
  const decision = state.decisions[card]
  if (decision?.kind === 'kept') return { state: 'kept', actions: state.lastKept === card ? ['undo'] : [] }
  if (decision?.kind === 'undone') {
    const { stayed } = decision
    const note =
      stayed === undefined ? undefined : `${stayed} has changed since Keep, so Undo left it as it is.`
    return { state: 'undone', actions: ['apply'], note }
  }
  return { state: 'older', actions: ['apply'] }
}

export function themeCardCss(theme: Theme): { text: string; note: string } | undefined {
  if (theme.css === undefined || theme.css.trim() === '') return undefined
  return {
    text: theme.css,
    note: 'Includes CSS. Read it before you keep it.',
  }
}
