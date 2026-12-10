import type { ReactNode } from 'react'
import { TrustScreen } from '~/components/trust-screen'
import { Button } from '~/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '~/components/ui/dialog'

interface ConfirmDeleteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description: ReactNode
  action: string
  pending: boolean
  disabled?: boolean
  onConfirm: () => void
  onExited?: () => void
  children?: ReactNode
}

export function ConfirmDeleteDialog({
  open,
  onOpenChange,
  title,
  description,
  action,
  pending,
  disabled = false,
  onConfirm,
  onExited,
  children,
}: ConfirmDeleteDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={(next) => !next && onExited?.()}>
      {open && <TrustScreen kind="delete-confirmation" />}
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          <DialogClose render={<Button variant="outline">Cancel</Button>} />
          <Button variant="destructive" pending={pending} disabled={disabled} onClick={onConfirm}>
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
