import { SectionTitle } from '~/components/section'
import { useId, useRef, useSyncExternalStore, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RADIUS_RANGE, type FontUse, type ThemeAppearance } from '@etlo/theme'
import { GripHorizontalIcon, MoonIcon, PlusIcon, RotateCcwIcon, SunIcon, XIcon } from 'lucide-react'
import { ColorField } from '~/components/color-field'
import { Alert, AlertAction, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
} from '~/components/ui/combobox'
import { Input } from '~/components/ui/input'
import { Slider } from '~/components/ui/slider'
import { MODAL_SURFACE } from '~/components/ui/surface'
import { Switch } from '~/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import {
  SettingRow,
  SettingsField,
  SettingsSection,
  SettingsSections,
} from '~/features/dashboard-editor/settings/settings-section'
import { cn } from '~/lib/cn'
import { desktop } from '~/lib/desktop'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { fontInstalled, installedFontFamilies } from '~/lib/installed-font'
import { useKeymap } from '~/lib/keymap'
import { queryKeys } from '~/lib/query-keys'
import { useMoreContrast } from '~/lib/use-appearance'
import { AllColorsPart } from './all-colors-part'
import { FindColorPicker } from './find-color-picker'
import { BackdropPart } from './backdrop-part'
import {
  STOCK_FONT_LABELS,
  fontChoices,
  fontSourceNote,
  installedFonts,
  noFontText,
  type InstalledFonts,
} from './font-choices'
import { createFontField, fontFieldText, isFontTextInvalid } from './font-field-store'
import { shouldEscapeCancel, type EscapeCheck } from './panel-escape-reducer'
import { THEME_EDITOR_WIDTH_PX, themeEditorPlace } from './panel-place-store'
import { ThemeCssPart } from './theme-css-part'
import { panelHeight, panelPlacement } from './panel-placement'
import { dispatchThemeEditor, useThemeEditor } from './theme-editor'
import type { ThemeEditorState } from './theme-editor-reducer'
import { editorView, type ThemeEditorView } from './theme-editor-view'

const VARIANTS = [
  { value: 'light', label: 'Light', icon: SunIcon },
  { value: 'dark', label: 'Dark', icon: MoonIcon },
] as const

function subscribeToResize(listener: () => void) {
  window.addEventListener('resize', listener)
  return () => window.removeEventListener('resize', listener)
}

function useWindowSize() {
  const width = useSyncExternalStore(subscribeToResize, () => window.innerWidth)
  const height = useSyncExternalStore(subscribeToResize, () => window.innerHeight)
  return { width, height }
}

function usePanelPlace() {
  const moved = useStore(themeEditorPlace)
  const windowSize = useWindowSize()
  const place = panelPlacement(moved, THEME_EDITOR_WIDTH_PX, windowSize)

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return
    event.currentTarget.setPointerCapture(event.pointerId)
    themeEditorPlace.startDrag({ x: event.clientX, y: event.clientY }, windowSize)
  }
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    themeEditorPlace.moveDrag({ x: event.clientX, y: event.clientY })
  }
  const endDrag = () => themeEditorPlace.endDrag(windowSize)
  return {
    place,
    maxHeight: panelHeight(place, windowSize),
    handleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onLostPointerCapture: endDrag,
    },
  }
}

function escapeCheck(event: KeyboardEvent, panel: HTMLElement | null): EscapeCheck {
  const target = event.target
  return {
    key: event.key,
    defaultPrevented: event.defaultPrevented,
    takenByOverlay:
      target instanceof Element &&
      target.closest('[data-slot="popover-content"], [role="menu"], [role="dialog"]') !== null,
    inPanel: target instanceof Node && (panel?.contains(target) ?? false),
    onBody: target === document.body,
  }
}

function useEscapeCancels(panel: RefObject<HTMLElement | null>) {
  useKeymap('overlay', (event) => {
    if (!shouldEscapeCancel(escapeCheck(event, panel.current))) return false
    dispatchThemeEditor({ type: 'escape-pressed' })
    return true
  })
}

function NamePart({ view }: { view: ThemeEditorView }) {
  return (
    <SettingsSection title="Name">
      <div className="flex flex-col gap-2">
        <Input
          aria-label="Name"
          value={view.name}
          maxLength={80}
          aria-invalid={view.nameProblem !== undefined}
          onChange={(event) => dispatchThemeEditor({ type: 'named', name: event.target.value })}
        />
        {view.nameProblem && <p className="text-destructive-foreground text-xs">{view.nameProblem}</p>}
        {view.copyOf && (
          <p className="text-muted-foreground text-xs">Saved as a copy. {view.copyOf} stays as it is.</p>
        )}
      </div>
    </SettingsSection>
  )
}

function VariantPart({ view }: { view: ThemeEditorView }) {
  return (
    <SettingsSection title="Variant">
      <div className="flex items-center gap-2">
        <Tabs
          value={view.variant}
          onValueChange={(variant) =>
            dispatchThemeEditor({ type: 'variant-shown', variant: variant as ThemeAppearance })
          }
        >
          <TabsList variant="bar" size="sm" aria-label="Variant">
            {VARIANTS.filter(({ value }) => value !== view.missing).map(({ value, label, icon: Icon }) => (
              <TabsTrigger key={value} value={value}>
                <Icon />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {view.missing && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (view.missing) dispatchThemeEditor({ type: 'variant-added', variant: view.missing })
            }}
          >
            <PlusIcon data-icon="inline-start" />
            Add {view.missing}
          </Button>
        )}
      </div>
    </SettingsSection>
  )
}

function SeedsPart({ view }: { view: ThemeEditorView }) {
  const { seeds, variant, handSet } = view
  const ownAccentId = useId()
  return (
    <SettingsSection title="Seeds">
      <SettingsField label="Background">
        <ColorField
          aria-label="Background"
          value={seeds.background}
          onChange={(color) => dispatchThemeEditor({ type: 'seed-set', seed: 'background', color })}
        />
      </SettingsField>
      <SettingsField label="Accent">
        <ColorField
          aria-label="Accent"
          value={seeds.accent}
          onChange={(color) => dispatchThemeEditor({ type: 'seed-set', seed: 'accent', color })}
        />
      </SettingsField>
      <SettingRow label={`Separate accent for ${variant}`} htmlFor={ownAccentId}>
        <Switch
          id={ownAccentId}
          checked={seeds.ownAccent}
          onCheckedChange={(own) => dispatchThemeEditor({ type: 'own-accent-set', own })}
        />
      </SettingRow>
      <SettingsField label={`Contrast: ${seeds.contrast}`}>
        <Slider
          aria-label="Contrast"
          value={seeds.contrast}
          min={0}
          max={100}
          step={1}
          onValueChange={(contrast) => dispatchThemeEditor({ type: 'contrast-set', contrast })}
        />
      </SettingsField>
      {handSet > 0 && (
        <Alert variant="muted">
          <AlertDescription>
            {handSet === 1 ? 'One color' : `${handSet} colors`} set by hand; seeds don't change{' '}
            {handSet === 1 ? 'it' : 'them'}.
          </AlertDescription>
          <AlertAction>
            <Button
              variant="outline"
              size="sm"
              onClick={() => dispatchThemeEditor({ type: 'hand-set-dropped' })}
            >
              Reset to seeds
            </Button>
          </AlertAction>
        </Alert>
      )}
    </SettingsSection>
  )
}

interface FontFieldProps {
  use: FontUse
  label: string
  view: ThemeEditorView
  installed: InstalledFonts
}

function FontField({ use, label, view, installed }: FontFieldProps) {
  const font = view.fonts[use]
  const field = useLocalStore(createFontField)
  const text = fontFieldText(useStore(field), font.named)
  const source = fontSourceNote(use, font.from)
  const groups = fontChoices(use, text, installed.families)
  return (
    <SettingsField label={label}>
      <Combobox
        filter={false}
        value={text}
        onValueChange={(next, details) => {
          const picked = details.reason === 'item-press' && details.item ? details.item.value : next
          field.edit(picked, (name) => dispatchThemeEditor({ type: 'font-set', use, name }))
        }}
        onOpenChange={(open, details) => {
          if (!open && details.reason === 'item-press' && field.getSnapshot() === STOCK_FONT_LABELS[use]) {
            field.edit('', (name) => dispatchThemeEditor({ type: 'font-set', use, name }))
          }
        }}
        openOnFocus
      >
        <ComboboxInput
          aria-label={label}
          placeholder={STOCK_FONT_LABELS[use]}
          spellCheck={false}
          aria-invalid={isFontTextInvalid(text)}
          onBlur={() => field.blur()}
        />
        <ComboboxContent>
          <ComboboxEmpty>{noFontText(installed)}</ComboboxEmpty>
          <ComboboxList>
            {groups.map((group) => (
              <ComboboxGroup key={group.label}>
                <ComboboxLabel>{group.label}</ComboboxLabel>
                {group.items.map((choice) => (
                  <ComboboxItem
                    key={choice.label}
                    value={choice.name ?? ''}
                    checked={choice.name === font.named}
                    style={{ fontFamily: choice.family }}
                  >
                    {choice.label}
                  </ComboboxItem>
                ))}
              </ComboboxGroup>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      {source && <span className="text-muted-foreground text-xs">{source}</span>}
    </SettingsField>
  )
}

function FontsAndRadiusPart({ view }: { view: ThemeEditorView }) {
  const { radius } = view
  const families = useQuery({
    queryKey: queryKeys.installedFonts,
    queryFn: installedFontFamilies,
    enabled: desktop !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
  })
  const installed = installedFonts(families.data)
  return (
    <SettingsSection title="Fonts and radius">
      <FontField use="interface" label="Interface font" view={view} installed={installed} />
      <FontField use="heading" label="Heading font" view={view} installed={installed} />
      <FontField use="code" label="Code font" view={view} installed={installed} />
      <SettingsField label={`Corner radius: ${radius.px} px${radius.set ? '' : ' (stock)'}`}>
        <div className="flex items-center gap-2">
          <Slider
            aria-label="Corner radius"
            className="flex-1"
            value={radius.px}
            min={RADIUS_RANGE.min}
            max={RADIUS_RANGE.max}
            step={1}
            onValueChange={(next) => dispatchThemeEditor({ type: 'radius-set', px: next })}
          />
          {radius.set && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Reset the corner radius to the stock one"
              tooltip="Reset to the stock radius"
              onClick={() => dispatchThemeEditor({ type: 'radius-set', px: undefined })}
            >
              <RotateCcwIcon />
            </Button>
          )}
        </div>
      </SettingsField>
    </SettingsSection>
  )
}

function panelTitle(view: ThemeEditorView) {
  if (view.copyOf) return `Copy of ${view.copyOf}`
  if (view.isNew) return 'New theme'
  return `Edit ${view.name.trim() || 'theme'}`
}

function ThemeEditorShell({
  picking,
  title,
  footer,
  children,
}: {
  picking: boolean
  title: string
  footer: ReactNode
  children: ReactNode
}) {
  const panel = useRef<HTMLElement>(null)
  const { place, maxHeight, handleProps } = usePanelPlace()
  useEscapeCancels(panel)
  return (
    <aside
      ref={panel}
      aria-label="Theme editor"
      data-slot="theme-editor"
      style={{ left: place.x, top: place.y, width: THEME_EDITOR_WIDTH_PX, maxHeight }}
      className={cn(
        MODAL_SURFACE,
        picking ? 'z-(--z-inspector)' : 'z-(--z-popup)',
        'fixed flex flex-col overflow-hidden text-ui [-webkit-app-region:no-drag]',
      )}
    >
      {/* CSS: the fixed, z-indexed panel is the picker's stacking context, so the picker covers the app and stays under it. */}
      {picking && <FindColorPicker />}
      <header
        {...handleProps}
        className="border-divider flex h-12 shrink-0 cursor-grab items-center gap-2 border-b pr-4 pl-6 select-none active:cursor-grabbing"
      >
        <GripHorizontalIcon className="text-faint-foreground size-3.5" />
        <SectionTitle className="min-w-0 flex-1 truncate">{title}</SectionTitle>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Cancel"
          tooltip="Cancel"
          className="-mr-1"
          onClick={() => dispatchThemeEditor({ type: 'cancelled' })}
        >
          <XIcon />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      {footer}
    </aside>
  )
}

function OpenThemeEditorPanel({ state }: { state: ThemeEditorState }) {
  const moreContrast = useMoreContrast()
  const view = editorView(state, { installed: fontInstalled, moreContrast })
  if (!view) return null
  const footer = (
    <footer className="border-divider flex shrink-0 flex-col gap-2 border-t px-6 py-4">
      {view.error && <p className="text-destructive-foreground text-xs">{view.error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={() => dispatchThemeEditor({ type: 'cancelled' })}>
          Cancel
        </Button>
        <Button
          pending={view.saving}
          disabled={view.nameProblem !== undefined || view.css.problems.length > 0}
          onClick={() => dispatchThemeEditor({ type: 'save-asked' })}
        >
          Save
        </Button>
      </div>
    </footer>
  )
  return (
    <ThemeEditorShell picking={view.find.picking} title={panelTitle(view)} footer={footer}>
      <SettingsSections>
        <NamePart view={view} />
        <VariantPart view={view} />
        <SeedsPart view={view} />
        <AllColorsPart view={view} />
        <FontsAndRadiusPart view={view} />
        <BackdropPart view={view.backdrop} variant={view.variant} />
        <ThemeCssPart view={view.css} />
      </SettingsSections>
    </ThemeEditorShell>
  )
}

export function ThemeEditorPanel() {
  const state = useThemeEditor()
  if (state.status === 'closed') return null
  return <OpenThemeEditorPanel state={state} />
}
