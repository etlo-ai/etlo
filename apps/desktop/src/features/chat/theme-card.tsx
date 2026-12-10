import type { Theme } from '@etlo/theme'
import { StyleIcon } from '~/components/icons'
import { Status } from '~/components/status'
import { ThemePreview } from '~/components/theme-preview'
import { Button } from '~/components/ui/button'
import { CodeBlock, CodeBlockContent } from '~/components/ui/code-block'
import { desktop } from '~/lib/desktop'
import { useEffectStore, useSelector, useStore } from '~/lib/effect-store'
import type { ThemeOffer } from '~/lib/engine'
import { plural } from '~/lib/format'
import { reportError } from '~/lib/errors'
import {
  chooseThemes,
  previewTheme,
  useDrawnAppearance,
  useKeptThemes,
  useThemeChoices,
} from '~/lib/use-appearance'
import { themeCardCss, themeCardView, type ThemeCardView } from './theme-card-reducer'
import {
  cardBusy,
  createThemeCardsStore,
  startThemeCardSession,
  themeCardSessionReducer,
} from './theme-card-store'
import { keepPlan, keptPictures } from './theme-keep'
import { BOXED_STEP } from './boxed-step'
import { cn } from '~/lib/cn'

const themeCardsStore = createThemeCardsStore(previewTheme)

const LABEL: Record<ThemeCardView['state'], string> = {
  previewing: 'Previewing',
  kept: 'Kept',
  undone: 'Undone',
  older: 'Proposed',
  refused: 'Refused',
}

const STATUS_TONE: Record<ThemeCardView['state'], 'ok' | 'idle' | 'info' | 'error'> = {
  previewing: 'info',
  kept: 'ok',
  undone: 'idle',
  older: 'idle',
  refused: 'error',
}

interface ThemeCardProps {
  card: string
  output: ThemeOffer
  streaming: boolean
}

export function ThemeCard({ card, output, streaming }: ThemeCardProps) {
  const state = useStore(themeCardsStore)
  const kept = useKeptThemes()
  const choices = useThemeChoices()
  const drawnAppearance = useDrawnAppearance()
  const proposed = output.proposed ? output.theme : undefined
  const backdropChanges = output.proposed ? output.backdropChanges : undefined
  const theme = proposed && kept ? keptPictures(proposed, kept, backdropChanges) : proposed

  const keep = async () => {
    if (!theme || !kept || !desktop) return
    const plan = keepPlan(theme, kept)
    const { receipt } = await desktop.themes.keep(plan.save)
    chooseThemes(plan.choices)
    themeCardsStore.dispatch({
      type: 'kept',
      card,
      before: { light: choices.light, dark: choices.dark, receipt },
    })
  }

  const undo = async () => {
    const decision = themeCardsStore.getSnapshot().decisions[card]
    let stayed: string | undefined
    if (decision?.kind === 'kept') {
      const { light, dark, receipt } = decision.before
      chooseThemes({ light, dark })
      if (desktop) ({ stayed } = await desktop.themes.undoKeep(receipt))
    }
    themeCardsStore.dispatch({ type: 'undone', card, stayed })
  }

  const session = useEffectStore(
    themeCardSessionReducer,
    (exec) => startThemeCardSession({ streaming, card, theme }, exec),
    {
      'arrive-live': (_state, effect) => {
        themeCardsStore.dispatch({ type: 'arrived-live', card: effect.card, theme: effect.theme })
        return undefined
      },
      'run-keep': (_state, { call }, dispatch) => {
        void keep()
          .catch((error: unknown) => reportError(error as Error, 'keep the theme'))
          .finally(() => dispatch({ type: 'action-finished', call }))
        return undefined
      },
      'run-undo': (_state, { call }, dispatch) => {
        void undo()
          .catch((error: unknown) => reportError(error as Error, 'undo the theme'))
          .finally(() => dispatch({ type: 'action-finished', call }))
        return undefined
      },
    },
  )
  const busy = useSelector(session, cardBusy)

  const view = themeCardView(state, card, output, { keeps: kept !== undefined })
  if (view.state === 'refused' || !theme) {
    return (
      <div className={cn(BOXED_STEP, 'gap-1')} data-step-card="">
        <span className="font-medium">The proposed theme was refused</span>
        {view.state === 'refused' && (
          <ul className="text-muted-foreground flex flex-col gap-0.5">
            {view.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  const shown = theme[drawnAppearance] ? drawnAppearance : theme.light ? 'light' : 'dark'
  const adjusted = adjustedRoles(output)
  const css = themeCardCss(theme)
  return (
    <div className={cn(BOXED_STEP, 'gap-3')} data-step-card="">
      <div className="flex min-w-0 items-center gap-2">
        <StyleIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="truncate font-medium">{theme.name}</span>
        <span className="text-muted-foreground min-w-0 flex-1 truncate">{variants(theme)}</span>
        <Status tone={STATUS_TONE[view.state]} label={LABEL[view.state]} />
      </div>
      <div className="flex items-center gap-3">
        <ThemePreview theme={theme} appearance={shown} className="aspect-[8/5] w-28 shrink-0" />
        <p className="text-muted-foreground min-w-0 flex-1">
          {adjusted.length === 0
            ? 'Every color is drawn as proposed.'
            : `${plural(adjusted.length, 'color')} adjusted to stay readable: ${adjusted.join(', ')}.`}
        </p>
      </div>
      {css && (
        <div className="flex flex-col gap-1.5">
          <p className="text-warning-foreground">{css.note}</p>
          <CodeBlock size="sm">
            <CodeBlockContent wrap aria-label={`${theme.name}’s CSS`} className="max-h-40 text-2xs/relaxed">
              {css.text}
            </CodeBlockContent>
          </CodeBlock>
        </div>
      )}
      {view.state === 'undone' && view.note && <p className="text-muted-foreground">{view.note}</p>}
      {view.actions.length > 0 && (
        <div className="flex gap-2">
          {view.actions.includes('keep') && (
            <Button size="sm" disabled={busy} onClick={() => session.dispatch({ type: 'keep-pressed' })}>
              Keep
            </Button>
          )}
          {view.actions.includes('undo') && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => session.dispatch({ type: 'undo-pressed' })}
            >
              Undo
            </Button>
          )}
          {view.actions.includes('apply') && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => themeCardsStore.dispatch({ type: 'applied', card, theme })}
            >
              Apply
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function variants(theme: Theme) {
  if (theme.light && theme.dark) return 'light and dark'
  return theme.light ? 'light only' : 'dark only'
}

function adjustedRoles(output: ThemeOffer) {
  if (!output.proposed) return []
  const roles = Object.values(output.adjusted).flatMap((adjusted) => adjusted.map((role) => role.role))
  return [...new Set(roles)]
}
