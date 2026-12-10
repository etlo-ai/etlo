import { FieldDescription } from '~/components/ui/field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import type { Choice } from './choice-setting'
import type { ConfigField } from './setup-progress'

interface ChoiceSelectProps {
  field: ConfigField
  offered: Choice[]
  chosen: Choice | undefined
  labelled: boolean
  onChoose: (value: string) => void
}

export function ChoiceSelect({ field, offered, chosen, labelled, onChoose }: ChoiceSelectProps) {
  return (
    <>
      <Select
        items={offered}
        value={chosen?.value ?? ''}
        onValueChange={(value) => onChoose(value as string)}
      >
        <SelectTrigger className="w-full" aria-label={labelled ? undefined : field.label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {offered.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {chosen?.description && <FieldDescription>{chosen.description}</FieldDescription>}
    </>
  )
}
