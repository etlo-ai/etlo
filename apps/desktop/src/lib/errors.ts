import { toast } from '~/components/ui/toast'
import { EngineError } from '~/lib/engine'

export function reportError(error: Error, what: string) {
  if (error instanceof EngineError && error.status === 403) {
    toast({ title: `Can't ${what}`, description: error.message, type: 'error' })
    return
  }
  toast({ title: `Couldn't ${what}: ${error.message}`, type: 'error' })
}
