import type { ImportChoice, ThemeImport } from '~/lib/desktop'

interface ImportButton {
  label: string
  choice: ImportChoice
  primary: boolean
}

export interface ImportPrompt {
  note: string
  buttons: ImportButton[]
  css: { text: string; note: string } | undefined
}

export function importPrompt(offer: ThemeImport): ImportPrompt {
  return { ...choicesFor(offer), css: cssOf(offer) }
}

function choicesFor({ existing }: ThemeImport): Omit<ImportPrompt, 'css'> {
  if (!existing) {
    return {
      note: 'It is added to your themes.',
      buttons: [{ label: 'Import theme', choice: 'keep-both', primary: true }],
    }
  }
  if (existing.builtIn) {
    return {
      note: `It has the id of the built-in theme ${existing.name}, which stays as it is, so this one is added as a copy.`,
      buttons: [{ label: 'Import as a copy', choice: 'keep-both', primary: true }],
    }
  }
  return {
    note: `You have a theme with its id, “${existing.name}”. Replace it with this one, or keep both and have this one as a copy.`,
    buttons: [
      { label: 'Replace', choice: 'replace', primary: false },
      { label: 'Keep both', choice: 'keep-both', primary: true },
    ],
  }
}

function cssOf({ theme }: ThemeImport): ImportPrompt['css'] {
  if (theme.css === undefined || theme.css.trim() === '') return undefined
  return {
    text: theme.css,
    note: `${theme.name} includes CSS that can restyle any part of the app. Read it before you add it.`,
  }
}
