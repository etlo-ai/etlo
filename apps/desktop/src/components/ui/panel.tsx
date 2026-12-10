import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '~/lib/cn'

const panelVariants = cva('flex flex-col overflow-hidden rounded-xl border border-border', {
  variants: {
    surface: {
      default: 'bg-background',
      card: 'bg-card',
    },
  },
  defaultVariants: {
    surface: 'default',
  },
})

function Panel({
  className,
  surface = 'default',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof panelVariants>) {
  return (
    <div
      data-slot="panel"
      data-surface={surface}
      className={cn(panelVariants({ surface, className }))}
      {...props}
    />
  )
}

const panelHeaderVariants = cva('flex min-h-9 flex-wrap items-center gap-2 bg-subtle px-4 py-1.5', {
  variants: {
    border: {
      bottom: 'border-b border-divider',
      none: '',
    },
  },
  defaultVariants: {
    border: 'bottom',
  },
})

function PanelHeader({
  className,
  border = 'bottom',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof panelHeaderVariants>) {
  return (
    <div data-slot="panel-header" className={cn(panelHeaderVariants({ border, className }))} {...props} />
  )
}

function PanelFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="panel-footer"
      className={cn(
        'flex flex-wrap items-center gap-2 border-t border-divider bg-subtle px-4 py-2',
        className,
      )}
      {...props}
    />
  )
}

export { Panel, PanelFooter, PanelHeader }
