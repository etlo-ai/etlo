import { useRef, type ChangeEvent } from 'react'
import {
  BACKDROP_IMAGE_TYPES,
  BLUR_RANGE,
  GRADIENT_STOPS,
  TINT_FLOOR,
  backdropImageType,
  gradientCss,
} from '@etlo/theme'
import { PlusIcon, XIcon } from 'lucide-react'
import { ColorField } from '~/components/color-field'
import { Button } from '~/components/ui/button'
import { ChipGroup } from '~/components/ui/chip-group'
import { Slider } from '~/components/ui/slider'
import { SettingsField, SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import { dispatchThemeEditor } from './theme-editor'
import type { BackdropKind, BackdropView } from './theme-editor-view'

const KIND_LABELS: Record<BackdropKind, string> = {
  none: 'None',
  image: 'Image',
  gradient: 'Gradient',
  scene: 'Scene',
}

const ACCEPT = Object.values(BACKDROP_IMAGE_TYPES)
  .map((type) => type.media)
  .join(',')

// JS: spreading a whole photo's bytes into one String.fromCharCode call overflows the call stack.
function dataUrl(bytes: Uint8Array, media: string) {
  let binary = ''
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  }
  return `data:${media};base64,${btoa(binary)}`
}

async function picked(event: ChangeEvent<HTMLInputElement>) {
  const file = event.target.files?.[0]
  // Chromium: a file input fires no change for the same file picked again unless its value was cleared.
  event.target.value = ''
  if (!file) return
  const bytes = new Uint8Array(await file.arrayBuffer())
  const type = backdropImageType(bytes)
  const url = type ? dataUrl(bytes, BACKDROP_IMAGE_TYPES[type].media) : ''
  dispatchThemeEditor({ type: 'backdrop-image-picked', bytes, url })
}

function GradientStops({ view }: { view: BackdropView }) {
  const { gradient } = view
  if (!gradient) return null
  return (
    <>
      <div className="ring-border h-6 rounded-md ring-1" style={{ backgroundImage: gradientCss(gradient) }} />
      <SettingsField label={`Angle: ${gradient.angle}°`}>
        <Slider
          aria-label="Angle"
          value={gradient.angle}
          min={0}
          max={360}
          step={1}
          onValueChange={(angle) => dispatchThemeEditor({ type: 'gradient-angle-set', angle })}
        />
      </SettingsField>
      <div className="flex flex-col gap-2">
        {gradient.stops.map((stop, index) => (
          <div key={index} className="flex items-center gap-2">
            <div className="w-36 shrink-0">
              <ColorField
                aria-label={`Stop ${index + 1}`}
                value={stop.color}
                onChange={(color) => dispatchThemeEditor({ type: 'gradient-stop-set', index, color })}
              />
            </div>
            <Slider
              aria-label={`Stop ${index + 1} position`}
              className="min-w-0 flex-1"
              value={stop.at}
              min={0}
              max={100}
              step={1}
              onValueChange={(at) => dispatchThemeEditor({ type: 'gradient-stop-set', index, at })}
            />
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Remove stop ${index + 1}`}
              tooltip="Remove stop"
              disabled={gradient.stops.length <= GRADIENT_STOPS.min}
              onClick={() => dispatchThemeEditor({ type: 'gradient-stop-removed', index })}
            >
              <XIcon />
            </Button>
          </div>
        ))}
        {gradient.stops.length < GRADIENT_STOPS.max && (
          <Button
            variant="ghost"
            size="sm"
            className="w-fit"
            onClick={() => dispatchThemeEditor({ type: 'gradient-stop-added' })}
          >
            <PlusIcon data-icon="inline-start" />
            Add stop
          </Button>
        )}
      </div>
    </>
  )
}

export function BackdropPart({ view, variant }: { view: BackdropView; variant: string }) {
  const input = useRef<HTMLInputElement>(null)
  const choose = () => input.current?.click()
  return (
    <SettingsSection title="Backdrop">
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        hidden
        aria-label="Backdrop image"
        onChange={(event) => void picked(event)}
      />
      <div className="flex flex-col gap-2">
        <ChipGroup<BackdropKind>
          aria-label="Backdrop"
          fill
          value={view.kind}
          options={view.kindsOffered.map((value) => ({ value, label: KIND_LABELS[value] }))}
          onValueChange={(kind) => {
            if (kind === 'none') dispatchThemeEditor({ type: 'backdrop-removed' })
            if (kind === 'gradient') dispatchThemeEditor({ type: 'backdrop-gradient-chosen' })
            if (kind === 'image') choose()
          }}
        />
        {view.problem && <p className="text-destructive-foreground text-xs">{view.problem}</p>}
        {view.kind === 'scene' && (
          <div className="flex items-center gap-2">
            <span
              aria-hidden
              className="ring-border size-10 shrink-0 rounded-md bg-cover bg-center ring-1"
              style={{ backgroundImage: view.sceneImageCss }}
            />
            <p className="text-muted-foreground text-xs">
              A drawn scene that moves unless the system asks for reduced motion. Pick None, Image or Gradient
              to replace it.
            </p>
          </div>
        )}
        {view.kind === 'none' && (
          <p className="text-muted-foreground text-xs">An image or gradient behind the app in {variant}.</p>
        )}
      </div>
      {view.kind === 'image' && (
        <div className="flex items-center gap-2">
          {view.image && (
            <img src={view.image} alt="" className="ring-border size-10 rounded-md object-cover ring-1" />
          )}
          <Button variant="outline" onClick={choose}>
            Choose another…
          </Button>
        </div>
      )}
      {view.kind === 'gradient' && <GradientStops view={view} />}
      {view.kind !== 'none' && (
        <>
          <SettingsField label={`Blur: ${view.blur} px`}>
            <Slider
              aria-label="Blur"
              value={view.blur}
              min={BLUR_RANGE.min}
              max={BLUR_RANGE.max}
              step={1}
              onValueChange={(blur) => dispatchThemeEditor({ type: 'backdrop-blur-set', blur })}
            />
          </SettingsField>
          <SettingsField label={`Tint: ${view.tint}%`}>
            <Slider
              aria-label="Tint"
              value={view.tint}
              min={TINT_FLOOR}
              max={100}
              step={1}
              onValueChange={(tint) => dispatchThemeEditor({ type: 'backdrop-tint-set', tint })}
            />
          </SettingsField>
          {view.opaqueTo !== undefined && (
            <p className="text-muted-foreground text-xs">
              Some surfaces go up to {view.opaqueTo}% so text stays readable.
            </p>
          )}
        </>
      )}
    </SettingsSection>
  )
}
