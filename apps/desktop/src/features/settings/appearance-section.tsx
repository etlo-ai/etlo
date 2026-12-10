import type { ThemeAppearance } from '@etlo/theme'
import { cn } from '~/lib/cn'
import { ThemePreview } from '~/components/theme-preview'
import { FOCUS_RING } from '~/components/ui/focus'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { Switch } from '~/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '~/components/ui/toggle-group'
import { SettingsGroup, SettingsRow } from '~/features/settings/settings-row'
import { YourThemes } from '~/features/settings/your-themes'
import type { Appearance } from '~shared/appearance'
import { desktop } from '~/lib/desktop'
import { themeDisplayName, themeOptions } from '~shared/theme-choices'
import {
  APPEARANCE_OPTIONS,
  setAppearance,
  setTheme,
  setThemeCss,
  useAppearance,
  useKeptThemes,
  useThemeChoices,
  useThemes,
} from '~/lib/use-appearance'

function ThemePicker({ appearance, label }: { appearance: ThemeAppearance; label: string }) {
  const kept = useKeptThemes()
  const options = themeOptions(useThemeChoices(), useThemes(), appearance, kept?.unreadable)
  const chosen = options.find((option) => option.chosen)
  return (
    <ToggleGroup
      unstyled
      aria-label={label}
      value={chosen ? [chosen.theme.id] : []}
      onValueChange={(next) => {
        const [picked] = next
        if (picked !== undefined) setTheme(appearance, picked as string)
      }}
      className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-4 p-6"
    >
      {options.map(({ theme }) => (
        <ToggleGroupItem
          key={theme.id}
          value={theme.id}
          className={cn(FOCUS_RING, 'group/theme flex flex-col gap-2 rounded-lg text-left')}
        >
          <ThemePreview
            theme={theme}
            appearance={appearance}
            className="ring-offset-card group-data-pressed/theme:ring-foreground aspect-[8/5] w-full ring-offset-2 group-data-pressed/theme:ring-2"
          />
          <span className="text-muted-foreground group-data-pressed/theme:text-foreground px-0.5 text-xs font-medium">
            {themeDisplayName(theme, appearance)}
          </span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

export function AppearanceSection({ onClose }: { onClose: () => void }) {
  const appearance = useAppearance()
  const { themeCss } = useThemeChoices()
  const kept = useKeptThemes()
  return (
    <>
      <SettingsGroup title="Appearance">
        <SettingsRow title="Appearance" description="Follow the system, or stay light or dark.">
          <Select
            items={APPEARANCE_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
            value={appearance}
            onValueChange={(value) => setAppearance(value as Appearance)}
          >
            <SelectTrigger aria-label="Appearance" className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {APPEARANCE_OPTIONS.map(({ value, label, icon: Icon }) => (
                <SelectItem key={value} value={value}>
                  <Icon />
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        {desktop && (
          <SettingsRow title="Theme CSS" description="Off keeps the theme's colors, fonts and backdrop.">
            <Switch aria-label="Theme CSS" checked={themeCss} onCheckedChange={setThemeCss} />
          </SettingsRow>
        )}
      </SettingsGroup>

      <SettingsGroup
        title="Light theme"
        note="The look of the whole app, dashboards included, while it is light."
      >
        <ThemePicker appearance="light" label="Light theme" />
      </SettingsGroup>

      <SettingsGroup
        title="Dark theme"
        note="The look while it is dark. It is the light theme’s until you pick one here, and the other way round."
      >
        <ThemePicker appearance="dark" label="Dark theme" />
      </SettingsGroup>

      {desktop && kept && <YourThemes bridge={desktop.themes} kept={kept} onEditorOpened={onClose} />}
    </>
  )
}
