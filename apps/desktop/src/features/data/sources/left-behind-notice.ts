import { toast } from '~/components/ui/toast'
import type { LeftBehindToast } from './left-behind'

export function showLeftBehind(told: LeftBehindToast) {
  toast({
    title: told.title,
    description: told.description,
    type: 'warning',
    duration: Number.POSITIVE_INFINITY,
    ...(told.statements.length > 0 && {
      action: {
        label: 'Copy the statements',
        onAction: () => void navigator.clipboard.writeText(told.statements.join('\n')),
      },
    }),
  })
}
