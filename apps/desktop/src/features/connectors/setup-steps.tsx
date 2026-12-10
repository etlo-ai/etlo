import { Fragment, type ReactNode } from 'react'
import { CheckIcon, ChevronRightIcon } from 'lucide-react'
import { cn } from '~/lib/cn'
import { GroupLabel } from '~/components/group-label'
import { Markdown } from '~/components/markdown'
import { Badge } from '~/components/ui/badge'
import { Button, buttonVariants } from '~/components/ui/button'
import { CardTitle } from '~/components/ui/card'
import { FieldGroup } from '~/components/ui/field'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { Fold } from './fold'
import { linkHost, type ConfigField, type SetupPage, type SetupStep } from './setup-progress'

interface SetupStepperProps {
  titles: string[]
  current: number
  done: boolean[]
  intro?: string
  onGo: (page: number) => void
}

export function SetupStepper({ titles, current, done, intro, onGo }: SetupStepperProps) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-4">
        <span className="text-muted-foreground text-xs tabular-nums">
          Step {current + 1} of {titles.length}
        </span>
        <nav aria-label="Steps" className="flex items-center gap-1.5">
          {titles.map((title, index) => (
            <Fragment key={index}>
              {index > 0 && (
                <span aria-hidden className={cn('h-px w-3', index <= current ? 'bg-primary' : 'bg-border')} />
              )}
              <StepLink
                title={title}
                number={index + 1}
                state={stepState(index, current, done)}
                onGo={index < current ? () => onGo(index) : undefined}
              />
            </Fragment>
          ))}
        </nav>
      </div>
      <CardTitle aria-current="step">{titles[current]}</CardTitle>
      {intro && <p className="text-muted-foreground text-ui/relaxed">{intro}</p>}
    </div>
  )
}

type StepState = 'current' | 'done' | 'other'

function stepState(index: number, current: number, done: boolean[]): StepState {
  if (index === current) return 'current'
  return done[index] ? 'done' : 'other'
}

function StepLink({
  title,
  number,
  state,
  onGo,
}: {
  title: string
  number: number
  state: StepState
  onGo?: () => void
}) {
  if (!onGo) {
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" />}>
          <StepMarker number={number} state={state} />
        </TooltipTrigger>
        <TooltipContent>{title}</TooltipContent>
      </Tooltip>
    )
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      tooltip={title}
      aria-label={`Back to step ${number}, ${title}`}
      onClick={onGo}
    >
      <StepMarker number={number} state={state} />
    </Button>
  )
}

function StepMarker({ number, state }: { number: number; state: StepState }) {
  return (
    <span
      className={cn(
        'flex size-5 shrink-0 items-center justify-center border-border rounded-full border text-2xs font-medium tabular-nums',
        state === 'done' && 'border-primary bg-primary text-primary-foreground',
        state === 'current' && 'border-foreground text-foreground',
        state === 'other' && 'text-muted-foreground',
      )}
    >
      {state === 'done' ? <CheckIcon className="size-3" /> : number}
    </span>
  )
}

interface SetupStepPageProps {
  page: Extract<SetupPage, { kind: 'step' }>
  showIntro?: boolean
  renderField: (field: ConfigField) => ReactNode
}

export function SetupStepPage({ page, showIntro = true, renderField }: SetupStepPageProps) {
  const guided = hasGuide(page.step)
  return (
    <FieldGroup>
      {showIntro && page.intro && <p className="text-muted-foreground text-ui/relaxed">{page.intro}</p>}
      {guided && (
        <div className="bg-subtle border-border overflow-hidden rounded-md border">
          <StepGuide step={page.step} framed />
        </div>
      )}
      {page.fields.map(renderField)}
      {page.notes.length > 0 && <Notes notes={page.notes} />}
    </FieldGroup>
  )
}

const hasGuide = (step: SetupStep) => Boolean(step.url || step.path || step.detail || step.permissions)

function StepGuideHeader({
  step,
  framed,
  bordered,
}: {
  step: SetupStep
  framed: boolean
  bordered: boolean
}) {
  if (!step.url && !step.path) return null
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs',
        framed && 'px-3 py-2',
        bordered && 'border-divider border-b',
      )}
    >
      {step.path && <ClickPath path={step.path} />}
      {step.url && (
        <a
          href={step.url}
          target="_blank"
          rel="noreferrer"
          className={cn(buttonVariants({ variant: 'link', size: 'inline' }), 'shrink-0')}
        >
          Open {linkHost(step.url)}
        </a>
      )}
    </div>
  )
}

function StepGuideBody({ step, framed }: { step: SetupStep; framed: boolean }) {
  if (!step.detail && !step.permissions) return null
  return (
    <div className={cn('flex flex-col gap-3', framed && 'p-3')}>
      {step.detail && (
        <div className="text-ui/relaxed">
          <Markdown>{step.detail}</Markdown>
        </div>
      )}
      {step.permissions && (
        <div className="flex flex-col gap-1.5">
          <GroupLabel>Permissions</GroupLabel>
          <div className="flex flex-wrap gap-1">
            {step.permissions.map((permission) => (
              <Badge key={permission} variant="outline">
                {permission}
              </Badge>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function StepGuide({ step, framed = false }: { step: SetupStep; framed?: boolean }) {
  if (!hasGuide(step)) return null
  const hasBody = Boolean(step.detail || step.permissions)
  return (
    <div className={cn('flex flex-col', !framed && 'gap-3')}>
      <StepGuideHeader step={step} framed={framed} bordered={framed && hasBody} />
      <StepGuideBody step={step} framed={framed} />
    </div>
  )
}

function ClickPath({ path }: { path: string[] }) {
  return (
    <span
      aria-label={path.join(', then ')}
      className="text-muted-foreground flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs"
    >
      {path.map((label, index) => (
        <Fragment key={index}>
          {index > 0 && <ChevronRightIcon aria-hidden className="size-3" />}
          <span>{label}</span>
        </Fragment>
      ))}
    </span>
  )
}

function Notes({ notes }: { notes: string[] }) {
  return (
    <Fold label="Good to know">
      <ul className="text-muted-foreground flex list-disc flex-col gap-1 pl-4 text-xs/relaxed">
        {notes.map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
    </Fold>
  )
}

export function HowToCreate({ steps }: { steps: SetupStep[] }) {
  return (
    <Fold label="How to create one">
      <div className="border-divider flex flex-col gap-3 border-l pl-3">
        {steps.map((step, index) => (
          <div key={index} className="flex flex-col gap-1.5">
            <span className="text-xs font-medium">{step.title}</span>
            <StepGuide step={step} />
          </div>
        ))}
      </div>
    </Fold>
  )
}
