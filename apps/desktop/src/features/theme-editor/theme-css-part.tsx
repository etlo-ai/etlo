import { css } from '@codemirror/lang-css'
import { COLOR_ROLES, PUBLISHED_SLOTS, SLOT_DRAWS, THEME_CSS_LIMIT } from '@etlo/theme'
import { ChevronRightIcon } from 'lucide-react'
import { CodeEditor } from '~/components/code-editor'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import { dispatchThemeEditor } from './theme-editor'
import type { ThemeEditorView } from './theme-editor-view'

const CSS_LANGUAGE = css()

function kilobytes(text: string) {
  return Math.round(new TextEncoder().encode(text).length / 102.4) / 10
}

function PublishedNames() {
  return (
    <Collapsible className="flex flex-col items-start text-xs">
      <CollapsibleTrigger render={<Button variant="plain" size="inline" />}>
        <ChevronRightIcon className="transition-transform group-data-open/button:rotate-90" />
        Stable names
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex max-h-64 w-full flex-col gap-2 overflow-y-auto pr-1">
        <p className="text-muted-foreground">
          Only these stay the same between versions. Dark mode: <code className="font-mono">.dark</code> on
          the root.
        </p>
        <ul aria-label="Slots" className="flex flex-col gap-1">
          {PUBLISHED_SLOTS.map((name) => (
            <li key={name}>
              <code className="font-mono">[data-slot=&quot;{name}&quot;]</code>
              {SLOT_DRAWS[name] && <span className="text-muted-foreground"> {SLOT_DRAWS[name]}</span>}
            </li>
          ))}
        </ul>
        <ul aria-label="Color roles" className="flex flex-col gap-0.5">
          {COLOR_ROLES.map((role) => (
            <li key={role.name}>
              <code className="font-mono">var(--{role.name})</code>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function ThemeCssPart({ view }: { view: ThemeEditorView['css'] }) {
  return (
    <SettingsSection title="Theme CSS" description="For what colors and fonts can’t do.">
      <div className="flex flex-col gap-2">
        <CodeEditor
          value={view.text}
          onChange={(text) => dispatchThemeEditor({ type: 'css-edited', css: text })}
          extensions={CSS_LANGUAGE}
          aria-label="Theme CSS"
          placeholder={'[data-slot="widget"] {\n  border-radius: 0;\n}'}
          className="max-h-80 min-h-28"
        />
        {view.problems.map((problem) => (
          <p key={problem} className="text-destructive-foreground text-xs">
            {problem}
          </p>
        ))}
        <p className="text-muted-foreground text-xs tabular-nums">
          {kilobytes(view.text)} of {THEME_CSS_LIMIT / 1024} KB
        </p>
      </div>
      <PublishedNames />
    </SettingsSection>
  )
}
