import { useMutation } from '@tanstack/react-query'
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
import { FieldError } from '~/components/ui/field'
import { toast } from '~/components/ui/toast'
import { client, type ResyncOf } from '~/lib/engine'
import { resyncWording } from './resync-wording'

interface ResyncDialogProps {
  source: { id: string; name: string }
  of: ResyncOf
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ResyncDialog({ source, of, open, onOpenChange }: ResyncDialogProps) {
  const wording = resyncWording(source.name, of)
  const resync = useMutation({
    mutationFn: () => client.sources.resync(source.id, of),
    onSuccess: ({ streams }) => {
      toast({ title: `Resyncing ${streams.join(', ')} from scratch.`, type: 'success' })
      onOpenChange(false)
    },
  })
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (!next) resync.reset()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{wording.title}</DialogTitle>
          <DialogDescription>{wording.reads}</DialogDescription>
        </DialogHeader>
        <p className="text-muted-foreground text-xs/relaxed">{wording.keeps}</p>
        {resync.error && <FieldError>{resync.error.message}</FieldError>}
        <DialogFooter>
          <DialogClose render={<Button variant="outline">Cancel</Button>} />
          <Button pending={resync.isPending} onClick={() => resync.mutate()}>
            Resync from scratch
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
