import { Button } from '~/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { createConnectionStringField } from '~/features/data/database/connection-string-field-store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { PasteState } from '../sources/source-form-reducer'

function pasteLine(paste: PasteState) {
  if (paste.status !== 'filled') {
    return 'Paste one to fill in the fields.'
  }
  if (paste.ignored.length === 0) return 'Filled in from the connection string.'
  return `Filled in. Left out ${paste.ignored.join(', ')}, which Etlo sets itself.`
}

export function ConnectionStringField({
  paste,
  onPaste,
}: {
  paste: PasteState
  onPaste: (text: string) => void
}) {
  const field = useLocalStore(createConnectionStringField)
  const draft = useStore(field)
  return (
    <Field>
      <FieldLabel htmlFor="connection-string">Connection string</FieldLabel>
      <div className="flex gap-2">
        <Input
          id="connection-string"
          data-agent-secret=""
          spellCheck={false}
          autoComplete="off"
          placeholder="postgres://user:password@host:5432/database"
          value={draft}
          onChange={(event) => field.edit(event.target.value)}
          onPaste={(event) => {
            event.preventDefault()
            field.submit(event.clipboardData.getData('text'), onPaste)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            field.submit(draft, onPaste)
          }}
        />
        <Button
          type="button"
          variant="outline"
          disabled={!draft.trim()}
          onClick={() => field.submit(draft, onPaste)}
        >
          Fill in
        </Button>
      </div>
      {paste.status === 'refused' ? (
        <FieldError>{paste.message}</FieldError>
      ) : (
        <FieldDescription>{pasteLine(paste)}</FieldDescription>
      )}
    </Field>
  )
}
