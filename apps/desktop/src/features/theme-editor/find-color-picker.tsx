import { Button } from '~/components/ui/button'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { FoundPart, PaintPart } from './find-color'
import { elementAt, findColorsOf, markUses, scrollToRole, scrollUnder } from './find-color-page'
import { createFindColorPicker } from './find-color-picker-store'
import { dispatchThemeEditor } from './theme-editor'
import type { ThemeEditorView } from './theme-editor-view'

const PART_LABEL: Record<PaintPart, string> = {
  fill: 'Fill',
  text: 'Text',
  border: 'Border',
  line: 'Line',
}

function FoundPartLine({ found }: { found: FoundPart }) {
  return (
    <li className="grid grid-cols-[2.75rem_minmax(0,1fr)] gap-x-2 gap-y-0.5">
      <span className="text-muted-foreground">{PART_LABEL[found.part]}</span>
      <div className="flex flex-wrap items-baseline gap-x-1.5">
        {found.roles.map(({ role, share }) => (
          <Button
            key={role}
            variant="text"
            size="inline"
            tooltip={`Go to ${role} and mark where it is drawn`}
            className="font-mono"
            onClick={() => {
              scrollToRole(role)
              markUses(role)
            }}
          >
            <span className="font-normal">
              {role}
              {share < 0.995 && <span className="text-muted-foreground"> at {Math.round(share * 100)}%</span>}
            </span>
          </Button>
        ))}
        {found.unmatched.length > 0 && (
          <span className="text-muted-foreground">
            {found.roles.length > 0 ? 'and ' : ''}
            {found.unmatched.join(', ')}, drawn by no color role
          </span>
        )}
      </div>
      {found.sameColor.length > 0 && (
        <span className="text-muted-foreground col-start-2">
          The same color as <span className="font-mono">{found.sameColor.join(', ')}</span>
        </span>
      )}
    </li>
  )
}

export function FindColor({ view }: { view: ThemeEditorView }) {
  const { picking, found } = view.find
  return (
    <>
      {picking && (
        <p className="text-muted-foreground text-xs">Click anything to see its colors. Esc to stop.</p>
      )}
      {found && (
        <ul
          aria-label="What draws what was clicked"
          className="bg-subtle flex flex-col gap-1 rounded-md px-3 py-2 text-xs"
        >
          {found.map((part) => (
            <FoundPartLine key={part.part} found={part} />
          ))}
          {found.length === 0 && (
            <li className="text-muted-foreground">Nothing there is drawn in a color.</li>
          )}
        </ul>
      )}
    </>
  )
}

export function FindColorPicker() {
  const picker = useLocalStore(createFindColorPicker)
  const over = useStore(picker)
  return (
    <>
      {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- picking is the pointer's; Escape is the keyboard's way out (theme-editor-panel.tsx) */}
      <div
        data-slot="find-color-picker"
        aria-label="Find a color: click anything in the app"
        className="fixed inset-0 -z-10 cursor-crosshair"
        onPointerMove={(event) =>
          picker.hover(elementAt(event.clientX, event.clientY)?.getBoundingClientRect())
        }
        onPointerLeave={() => picker.clear()}
        onPointerDown={(event) => event.preventDefault()}
        onContextMenu={(event) => event.preventDefault()}
        onWheel={(event) => {
          picker.clear()
          scrollUnder(event.clientX, event.clientY, { x: event.deltaX, y: event.deltaY })
        }}
        onClick={(event) => {
          const element = elementAt(event.clientX, event.clientY)
          if (!element) return
          const found = findColorsOf(element)
          dispatchThemeEditor({ type: 'color-found', found })
          const first = found.flatMap((part) => part.roles)[0]
          if (first) requestAnimationFrame(() => scrollToRole(first.role))
        }}
      />
      {over && (
        <div
          data-slot="find-color-picker"
          aria-hidden
          className="outline-primary ring-background pointer-events-none fixed -z-10 rounded-xs outline-2 ring-2"
          style={{ left: over.left, top: over.top, width: over.width, height: over.height }}
        />
      )}
    </>
  )
}
