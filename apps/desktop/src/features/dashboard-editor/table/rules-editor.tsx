import { PlusIcon, XIcon } from 'lucide-react'
import { cn } from '~/lib/cn'
import { Button } from '~/components/ui/button'
import { ChipGroup, type ChipOption } from '~/components/ui/chip-group'
import { Input } from '~/components/ui/input'
import {
  parseBound,
  ruleKind,
  withRuleKind,
  type ColumnProblem,
  type RuleKind,
} from '~/features/dashboard-editor/table/cell-rules'
import type { ApplyOptions } from '~/features/dashboard-editor/draft/draft'
import { SettingsField, useTypedText } from '~/features/dashboard-editor/settings/settings-section'
import type { CellRule, CellTone } from '~/lib/engine'

export const TONE_DOT: Record<CellTone, string> = {
  good: 'bg-success',
  bad: 'bg-destructive',
  warning: 'bg-warning',
}

const KINDS: ChipOption<RuleKind>[] = [
  { value: 'below', label: '<', tooltip: 'Below' },
  { value: 'above', label: '>', tooltip: 'Above' },
  { value: 'between', label: '< >', tooltip: 'Between' },
]

const toneChip = (value: CellTone, name: string): ChipOption<CellTone> => ({
  value,
  tooltip: name,
  label: (
    <span className="flex items-center gap-1.5">
      <span className={cn('size-1.5 rounded-full', TONE_DOT[value])} />
      {name}
    </span>
  ),
})

const TONES = [toneChip('bad', 'Bad'), toneChip('warning', 'Warn'), toneChip('good', 'Good')]

const NEW_RULE: CellRule = { below: 0, tone: 'bad' }

interface RulesEditorProps {
  rules: readonly CellRule[]
  problem: ColumnProblem | null
  onChange: (rules: CellRule[], options?: ApplyOptions) => void
  mergeKey: string
}

export function RulesEditor({ rules, problem, onChange, mergeKey }: RulesEditorProps) {
  const update = (index: number, rule: CellRule, options?: ApplyOptions) =>
    onChange(
      rules.map((other, i) => (i === index ? rule : other)),
      options,
    )
  return (
    <SettingsField
      label="Color when"
      action={
        <Button variant="ghost" size="sm" className="-mr-2" onClick={() => onChange([...rules, NEW_RULE])}>
          <PlusIcon data-icon="inline-start" />
          Add rule
        </Button>
      }
    >
      {rules.map((rule, index) => (
        <div key={index} className="flex flex-col gap-2">
          <RuleRow
            rule={rule}
            invalid={problem?.rule === index}
            onChange={(next, options) => update(index, next, options)}
            onRemove={() => onChange(rules.filter((_, i) => i !== index))}
            mergeKey={`${mergeKey}.rules.${index}`}
          />
          {problem?.rule === index && <ProblemText message={problem.message} />}
        </div>
      ))}
      {problem && problem.rule === undefined && <ProblemText message={problem.message} />}
    </SettingsField>
  )
}

export function ProblemText({ message }: { message: string }) {
  return <p className="text-destructive-foreground text-xs leading-relaxed">{message}</p>
}

function RuleRow({
  rule,
  invalid,
  onChange,
  onRemove,
  mergeKey,
}: {
  rule: CellRule
  invalid: boolean
  onChange: (rule: CellRule, options?: ApplyOptions) => void
  onRemove: () => void
  mergeKey: string
}) {
  const kind = ruleKind(rule)
  const bound = (side: 'above' | 'below', label: string) => (
    <BoundInput
      label={label}
      value={rule[side]}
      invalid={invalid}
      onChange={(value) => onChange({ ...rule, [side]: value }, { merge: `${mergeKey}.${side}` })}
    />
  )
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <ChipGroup
          aria-label="Matches values"
          className="flex-nowrap"
          value={kind}
          options={KINDS}
          onValueChange={(next) => onChange(withRuleKind(rule, next))}
        />
        {kind === 'between' ? (
          <>
            {bound('above', 'Above')}
            <span className="text-muted-foreground text-xs">and</span>
            {bound('below', 'Below')}
          </>
        ) : (
          bound(kind, kind === 'above' ? 'Above' : 'Below')
        )}
        <Button
          variant="ghost"
          size="icon"
          aria-label="Remove rule"
          tooltip="Remove rule"
          className="ml-auto"
          onClick={onRemove}
        >
          <XIcon />
        </Button>
      </div>
      <ChipGroup
        fill
        aria-label="Tone"
        value={rule.tone}
        options={TONES}
        onValueChange={(tone) => onChange({ ...rule, tone })}
      />
    </div>
  )
}

function boundText(value: number | undefined) {
  return value === undefined ? '' : String(value)
}

function BoundInput({
  label,
  value,
  invalid,
  onChange,
}: {
  label: string
  value: number | undefined
  invalid: boolean
  onChange: (value: number) => void
}) {
  const committed = boundText(value)
  const [text, typeText, clearText] = useTypedText(committed, committed)
  const unreadable = parseBound(text) === null
  return (
    <Input
      aria-label={label}
      aria-invalid={invalid || unreadable || undefined}
      inputMode="decimal"
      className="w-16 flex-1"
      value={text}
      onChange={(event) => {
        const parsed = parseBound(event.target.value)
        typeText(event.target.value, parsed === null ? undefined : String(parsed))
        if (parsed !== null && parsed !== value) onChange(parsed)
      }}
      onBlur={clearText}
    />
  )
}
