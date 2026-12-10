import { Kbd } from '~/components/ui/kbd'
import { shortcutKeys, shortcutLabel } from '~/lib/keys'

interface ShortcutProps {
  keys: string
  variant?: 'keys' | 'text'
}

export function Shortcut({ keys, variant = 'keys' }: ShortcutProps) {
  if (variant === 'text') {
    return (
      <span data-slot="shortcut" className="text-muted-foreground ms-auto text-2xs">
        {shortcutLabel(keys)}
      </span>
    )
  }
  return (
    <span data-slot="shortcut" className="inline-flex shrink-0 items-center gap-0.5">
      {shortcutKeys(keys).map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
    </span>
  )
}
