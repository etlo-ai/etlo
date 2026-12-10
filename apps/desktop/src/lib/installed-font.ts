import { isFontName } from '@etlo/theme'

interface LocalFont {
  family: string
}

type LocalFontAccess = Window & { queryLocalFonts?: () => Promise<LocalFont[]> }

export async function installedFontFamilies(): Promise<string[]> {
  const access = window as LocalFontAccess
  if (!access.queryLocalFonts) return []
  const families = new Set((await access.queryLocalFonts()).map((font) => font.family).filter(isFontName))
  return [...families].toSorted((one, other) => one.localeCompare(other))
}

export function fontInstalled(name: string): boolean {
  let installed = known.get(name)
  if (installed === undefined) {
    installed = measure(name)
    known.set(name, installed)
  }
  return installed
}

const known = new Map<string, boolean>()

const GENERIC = ['monospace', 'serif', 'sans-serif']
const SAMPLE = 'mmmmmmmmmlliWW0123456789 Quizzical jackdaws'

function measure(name: string) {
  const context = document.createElement('canvas').getContext('2d')
  if (!context) return true
  const width = (font: string) => {
    context.font = `72px ${font}`
    return context.measureText(SAMPLE).width
  }
  return GENERIC.some((generic) => width(`"${name}", ${generic}`) !== width(generic))
}
