import { PlusIcon, XIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { Input } from '~/components/ui/input'
import { takes } from '~/features/dashboard-editor/settings/chart-style'
import {
  NumberInput,
  SettingRow,
  SettingsSection,
  useTypedText,
} from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { resolvedWidget } from '~/features/dashboard/widgets/resolved-widget'
import type { ReferenceLine, WidgetData, WidgetDef } from '~/lib/engine'

type YAxisConfig = NonNullable<WidgetDef['yAxis']>
type ValueReferenceLine = Extract<ReferenceLine, { value: number }>
type EventReferenceLine = Extract<ReferenceLine, { x: string | number }>

function isEmptyYAxis(yAxis: YAxisConfig) {
  return (
    yAxis.min === undefined &&
    yAxis.max === undefined &&
    yAxis.label === undefined &&
    yAxis.rightLabel === undefined
  )
}

function hasRightAxis(widget: WidgetDef) {
  if (widget.yAxis?.rightLabel !== undefined) return true
  return Object.values(widget.columns ?? {}).some((column) => column.axis === 'right')
}

function xColumnOf(widget: WidgetDef, data: WidgetData | undefined) {
  const result = data?.result
  if (!result) return undefined
  const resolved = resolvedWidget(widget, data)
  const name = resolved.x ?? result.columns[0]?.name
  return name ? result.columns.find((column) => column.name === name) : undefined
}

function hasNumericX(widget: WidgetDef, data: WidgetData | undefined): boolean {
  if (widget.type === 'waterfall') return false
  if (widget.type === 'scatter') return true
  return xColumnOf(widget, data)?.kind === 'number'
}

function firstRowX(widget: WidgetDef, data: WidgetData | undefined): unknown {
  const column = xColumnOf(widget, data)
  if (!column) return undefined
  return data?.result?.rows[0]?.[column.name]
}

function defaultEventX(widget: WidgetDef, data: WidgetData | undefined): string | number {
  const raw = firstRowX(widget, data)
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return widget.type === 'waterfall' ? String(raw) : raw
  }
  if (typeof raw === 'string' && raw.trim() !== '') return raw
  return hasNumericX(widget, data) ? 0 : 'Event'
}

function parseEventX(raw: string, numeric: boolean): string | number | undefined {
  if (raw.trim() === '') return undefined
  if (!numeric) return raw
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

export function AxisSection({ widget, data, set }: WidgetSectionProps) {
  const showX = takes(widget.type, 'xAxis')
  const showY = takes(widget.type, 'yAxis')
  const showRefs = takes(widget.type, 'referenceLines')
  if (!showX && !showY && !showRefs) return null

  const lines = widget.referenceLines ?? []
  const setLines = (next: ReferenceLine[], merge?: string) =>
    set({ referenceLines: next.length > 0 ? next : undefined }, merge ? { merge } : undefined)
  const setYAxis = (patch: Partial<YAxisConfig>, field: keyof YAxisConfig) => {
    const yAxis: YAxisConfig = { ...widget.yAxis, ...patch }
    set({ yAxis: isEmptyYAxis(yAxis) ? undefined : yAxis }, { merge: `${widget.id}.yAxis.${field}` })
  }
  const setXTitle = (value: string) => {
    const label = value || undefined
    set({ xAxis: label ? { label } : undefined }, { merge: `${widget.id}.xAxis.label` })
  }

  return (
    <SettingsSection
      title="Axis and goals"
      action={
        showRefs && (
          <AddReferenceMenu
            onAddGoalLine={() => setLines([...lines, { value: 0, label: 'Goal' }])}
            onAddGoalBand={() => setLines([...lines, { value: 0, to: 100, label: 'Target' }])}
            onAddEventMarker={() => setLines([...lines, { x: defaultEventX(widget, data), label: 'Event' }])}
          />
        )
      }
    >
      {showY && <ValueBoundsRow yAxis={widget.yAxis} onChange={setYAxis} />}
      <AxisTitleFields widget={widget} showX={showX} showY={showY} onXTitle={setXTitle} onYAxis={setYAxis} />
      {showRefs && (
        <ReferenceList
          widgetId={widget.id}
          lines={lines}
          numericX={hasNumericX(widget, data)}
          stringOnly={widget.type === 'waterfall'}
          onChange={setLines}
        />
      )}
    </SettingsSection>
  )
}

function ValueBoundsRow({
  yAxis,
  onChange,
}: {
  yAxis: WidgetDef['yAxis']
  onChange: (patch: Partial<YAxisConfig>, field: keyof YAxisConfig) => void
}) {
  return (
    <SettingRow label="Value axis">
      <NumberInput
        aria-label="Value axis minimum"
        className="w-20"
        placeholder="Min"
        value={yAxis?.min}
        onValueChange={(min) => onChange({ min }, 'min')}
      />
      <NumberInput
        aria-label="Value axis maximum"
        className="w-20"
        placeholder="Max"
        value={yAxis?.max}
        onValueChange={(max) => onChange({ max }, 'max')}
      />
    </SettingRow>
  )
}

function AxisTitleRow({
  label,
  value,
  onChange,
}: {
  label: string
  value: string | undefined
  onChange: (value: string) => void
}) {
  return (
    <SettingRow label={label}>
      <Input
        aria-label={label}
        className="w-40"
        placeholder="Optional"
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value)}
      />
    </SettingRow>
  )
}

function AxisTitleFields({
  widget,
  showX,
  showY,
  onXTitle,
  onYAxis,
}: {
  widget: WidgetDef
  showX: boolean
  showY: boolean
  onXTitle: (value: string) => void
  onYAxis: (patch: Partial<YAxisConfig>, field: keyof YAxisConfig) => void
}) {
  const yAxis = widget.yAxis
  return (
    <>
      {showX && <AxisTitleRow label="X axis title" value={widget.xAxis?.label} onChange={onXTitle} />}
      {showY && (
        <AxisTitleRow
          label="Y axis title"
          value={yAxis?.label}
          onChange={(value) => onYAxis({ label: value || undefined }, 'label')}
        />
      )}
      {showY && hasRightAxis(widget) && (
        <AxisTitleRow
          label="Right Y axis title"
          value={yAxis?.rightLabel}
          onChange={(value) => onYAxis({ rightLabel: value || undefined }, 'rightLabel')}
        />
      )}
    </>
  )
}

function ReferenceList({
  widgetId,
  lines,
  numericX,
  stringOnly,
  onChange,
}: {
  widgetId: string
  lines: ReferenceLine[]
  numericX: boolean
  stringOnly: boolean
  onChange: (next: ReferenceLine[], merge?: string) => void
}) {
  return lines.map((line, index) => (
    <ReferenceRow
      key={index}
      index={index}
      line={line}
      numericX={numericX}
      stringOnly={stringOnly}
      onChange={(next, field) =>
        onChange(
          lines.map((other, at) => (at === index ? next : other)),
          `${widgetId}.referenceLines.${index}.${field}`,
        )
      }
      onRemove={() => onChange(lines.filter((_, at) => at !== index))}
    />
  ))
}

function AddReferenceMenu({
  onAddGoalLine,
  onAddGoalBand,
  onAddEventMarker,
}: {
  onAddGoalLine: () => void
  onAddGoalBand: () => void
  onAddEventMarker: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="sm" />}>
        <PlusIcon data-icon="inline-start" />
        Add goal
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={onAddGoalLine}>Goal line</DropdownMenuItem>
        <DropdownMenuItem onClick={onAddGoalBand}>Goal band</DropdownMenuItem>
        <DropdownMenuItem onClick={onAddEventMarker}>Event marker</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type ReferenceField = 'label' | 'value' | 'to' | 'x'

interface ReferenceRowProps {
  index: number
  line: ReferenceLine
  numericX: boolean
  stringOnly: boolean
  onChange: (next: ReferenceLine, field: ReferenceField) => void
  onRemove: () => void
}

function ReferenceRow({ index, line, numericX, stringOnly, onChange, onRemove }: ReferenceRowProps) {
  if (line.x !== undefined) {
    return (
      <EventMarkerRow
        index={index}
        line={line}
        numericX={numericX}
        stringOnly={stringOnly}
        onChange={onChange}
        onRemove={onRemove}
      />
    )
  }
  if (line.to !== undefined) {
    return <GoalBandRow index={index} line={line} onChange={onChange} onRemove={onRemove} />
  }
  return <GoalLineRow index={index} line={line} onChange={onChange} onRemove={onRemove} />
}

function GoalLineRow({
  index,
  line,
  onChange,
  onRemove,
}: {
  index: number
  line: ValueReferenceLine
  onChange: (next: ReferenceLine, field: ReferenceField) => void
  onRemove: () => void
}) {
  const name = `Goal line ${index + 1}`
  return (
    <div className="flex items-center gap-2">
      <Input
        aria-label={`${name} label`}
        className="flex-1"
        placeholder="Label"
        value={line.label ?? ''}
        onChange={(event) => onChange({ ...line, label: event.target.value || undefined }, 'label')}
      />
      <NumberInput
        aria-label={`${name} value`}
        className="w-28"
        value={line.value}
        onValueChange={(value) => value !== undefined && onChange({ ...line, value }, 'value')}
      />
      <RemoveReferenceButton name={name} onRemove={onRemove} />
    </div>
  )
}

function GoalBandRow({
  index,
  line,
  onChange,
  onRemove,
}: {
  index: number
  line: ValueReferenceLine
  onChange: (next: ReferenceLine, field: ReferenceField) => void
  onRemove: () => void
}) {
  const name = `Goal band ${index + 1}`
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <Input
          aria-label={`${name} label`}
          className="flex-1"
          placeholder="Band label"
          value={line.label ?? ''}
          onChange={(event) => onChange({ ...line, label: event.target.value || undefined }, 'label')}
        />
        <RemoveReferenceButton name={name} onRemove={onRemove} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <NumberInput
          aria-label={`${name} from`}
          placeholder="From"
          value={line.value}
          onValueChange={(value) => value !== undefined && onChange({ ...line, value }, 'value')}
        />
        <NumberInput
          aria-label={`${name} to`}
          placeholder="To"
          value={line.to}
          onValueChange={(to) => to !== undefined && onChange({ ...line, to }, 'to')}
        />
      </div>
    </div>
  )
}

function EventMarkerRow({
  index,
  line,
  numericX,
  stringOnly,
  onChange,
  onRemove,
}: {
  index: number
  line: EventReferenceLine
  numericX: boolean
  stringOnly: boolean
  onChange: (next: ReferenceLine, field: ReferenceField) => void
  onRemove: () => void
}) {
  const name = `Event marker ${index + 1}`
  const current = String(line.x)
  const parseNumeric = !stringOnly && (numericX || typeof line.x === 'number')
  const [xText, typeXText] = useTypedText(current, current)
  return (
    <div className="flex items-center gap-2">
      <Input
        aria-label={`${name} label`}
        className="flex-1"
        placeholder="Label"
        value={line.label ?? ''}
        onChange={(event) => onChange({ ...line, label: event.target.value || undefined }, 'label')}
      />
      <Input
        aria-label={`${name} x value`}
        className="w-28"
        placeholder="X value"
        value={xText}
        onChange={(event) => {
          const typed = event.target.value
          const parsed = parseEventX(typed, parseNumeric)
          typeXText(typed, parsed === undefined ? undefined : String(parsed))
          if (parsed !== undefined) onChange({ ...line, x: parsed }, 'x')
        }}
      />
      <RemoveReferenceButton name={name} onRemove={onRemove} />
    </div>
  )
}

function RemoveReferenceButton({ name, onRemove }: { name: string; onRemove: () => void }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`Remove ${name.toLowerCase()}`}
      tooltip={`Remove ${name.toLowerCase()}`}
      onClick={onRemove}
    >
      <XIcon />
    </Button>
  )
}
