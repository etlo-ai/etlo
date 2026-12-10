import { GLASS_ROLES, gradientCss, sceneCss, type ResolvedBackdrop } from '@etlo/theme'
import type { AppearanceStorage } from '~shared/appearance'
import { themePaint, type ThemePaint } from '~shared/theme-paint'
import type { BeyondColors } from '~/lib/trust-screens'

export { themePaint, type ThemePaint }

const PAINT_KEY = 'etlo:theme-paint'

export function keepPaint(storage: AppearanceStorage, paint: ThemePaint) {
  storage.write(PAINT_KEY, JSON.stringify({ light: paint.light, dark: paint.dark }))
}

export interface BackdropDrawing {
  picture: string
  blurPx: number
  glass: Record<string, string>
}

const DRAWABLE_IMAGE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/

function backdropPicture(backdrop: ResolvedBackdrop, image: string | undefined): string | undefined {
  if (backdrop.gradient) return gradientCss(backdrop.gradient)
  if (backdrop.scene !== undefined) return sceneCss(backdrop.scene)
  return image !== undefined && DRAWABLE_IMAGE.test(image) ? `url("${image}")` : undefined
}

export function backdropDrawing(
  backdrop: ResolvedBackdrop | undefined,
  image: string | undefined,
  beyond: BeyondColors,
): BackdropDrawing | undefined {
  if (!backdrop || !beyond.backdrop) return undefined
  const picture = backdropPicture(backdrop, image)
  if (!picture) return undefined
  const glass = Object.fromEntries(GLASS_ROLES.map((role) => [`--glass-${role}`, backdrop.glass[role]]))
  return { picture, blurPx: backdrop.blur, glass }
}
