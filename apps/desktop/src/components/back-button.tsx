import { ArrowLeftIcon } from 'lucide-react'
import { Shortcut } from '~/components/shortcut'
import { Button } from '~/components/ui/button'

interface BackButtonProps {
  to: string
  labelled?: boolean
  onClick: () => void
}

export function BackButton({ to, labelled = false, onClick }: BackButtonProps) {
  const tooltip = (
    <>
      Back to {to}
      <Shortcut keys="Mod-[" />
    </>
  )
  if (labelled) {
    return (
      <Button
        variant="ghost"
        className="-ms-1"
        aria-label={`Back to ${to}`}
        tooltip={tooltip}
        onClick={onClick}
      >
        <ArrowLeftIcon data-icon="inline-start" />
        {to}
      </Button>
    )
  }
  return (
    <Button variant="ghost" size="icon" aria-label={`Back to ${to}`} tooltip={tooltip} onClick={onClick}>
      <ArrowLeftIcon />
    </Button>
  )
}
