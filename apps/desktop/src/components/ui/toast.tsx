import type * as React from 'react'
import * as ToastPrimitive from '@ui-sdk/react/toast'
import { cn } from '~/lib/cn'

import { Button } from '~/components/ui/button'
import { FOCUS_RING } from '~/components/ui/focus'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { Spinner } from '~/components/ui/spinner'
import { XIcon } from 'lucide-react'
import { ErrorIcon, InfoIcon, SuccessIcon, WarningIcon } from '~/components/icons'

const createToaster = ToastPrimitive.createToaster
const toast = createToaster({ duration: 4000 })

function ToastRegion({ className, ...props }: React.ComponentProps<typeof ToastPrimitive.ToastRegion>) {
  return (
    <ToastPrimitive.ToastRegion
      className={cn(
        'pointer-events-none fixed inset-x-4 top-auto bottom-4 z-(--z-toast) m-0 mx-auto w-auto max-w-[340px] overflow-visible border-0 bg-transparent p-0 outline-none sm:right-[calc(var(--toast-clearance,0px)+1rem)] sm:left-auto sm:mx-0 sm:w-full',
        className,
      )}
      {...props}
    />
  )
}

function Toast({ className, ...props }: React.ComponentProps<typeof ToastPrimitive.Toast>) {
  return (
    <ToastPrimitive.Toast
      className={cn(
        POPUP_SURFACE,
        FOCUS_RING,
        'group/toast pointer-events-auto absolute right-0 bottom-0 z-[calc(1000-var(--toast-index))] w-full origin-bottom will-change-transform select-none [-webkit-app-region:no-drag]',
        '[--gap:0.5rem] [--height:var(--toast-front-height,var(--toast-height))] [--offset-y:calc(var(--toast-offset,0px)*-1+calc(var(--toast-index)*var(--gap)*-1)+var(--toast-swipe-y,0px))] [--peek:0.5rem] [--scale:calc(max(0,1-(var(--toast-index)*0.06)))] [--shrink:calc(1-var(--scale))]',
        'h-(--height) [transform:translateX(var(--toast-swipe-x,0px))_translateY(calc(var(--toast-swipe-y,0px)-(var(--toast-index)*var(--peek))-(var(--shrink)*var(--height))))_scale(var(--scale))] [transition:transform_200ms_cubic-bezier(0.16,1,0.3,1),opacity_160ms_ease-out,height_150ms_ease-out] data-swiping:transition-none',
        "after:absolute after:top-full after:left-0 after:h-[calc(var(--gap)+1px)] after:w-full after:content-['']",
        'data-expanded:h-(--toast-height) data-expanded:[transform:translateX(var(--toast-swipe-x,0px))_translateY(var(--offset-y))]',
        'data-starting-style:opacity-0 data-starting-style:[transform:translateY(16px)_scale(0.98)]',
        '[&[data-ending-style]:not([data-swipe-direction])]:opacity-0 [&[data-ending-style]:not([data-swipe-direction])]:[transform:translateY(12px)_scale(0.98)]',
        'data-ending-style:data-[swipe-direction=down]:[transform:translateY(calc(var(--toast-swipe-y,0px)+150%))]',
        'data-ending-style:data-[swipe-direction=left]:[transform:translateX(calc(var(--toast-swipe-x,0px)-150%))_translateY(var(--offset-y))]',
        'data-ending-style:data-[swipe-direction=right]:[transform:translateX(calc(var(--toast-swipe-x,0px)+150%))_translateY(var(--offset-y))]',
        'data-ending-style:data-[swipe-direction=up]:[transform:translateY(calc(var(--toast-swipe-y,0px)-150%))]',
        'data-expanded:data-ending-style:data-[swipe-direction=down]:[transform:translateY(calc(var(--toast-swipe-y,0px)+150%))]',
        'data-expanded:data-ending-style:data-[swipe-direction=left]:[transform:translateX(calc(var(--toast-swipe-x,0px)-150%))_translateY(var(--offset-y))]',
        'data-expanded:data-ending-style:data-[swipe-direction=right]:[transform:translateX(calc(var(--toast-swipe-x,0px)+150%))_translateY(var(--offset-y))]',
        'data-expanded:data-ending-style:data-[swipe-direction=up]:[transform:translateY(calc(var(--toast-swipe-y,0px)-150%))]',
        className,
      )}
      {...props}
    />
  )
}

function ToastContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="toast-content"
      className={cn(
        'flex h-full items-center gap-3 overflow-hidden p-3 transition-opacity duration-150 ease-out group-not-data-front/toast:opacity-0 group-data-expanded/toast:opacity-100',
        className,
      )}
      {...props}
    />
  )
}

function ToastTitle({ className, ...props }: React.ComponentProps<typeof ToastPrimitive.ToastTitle>) {
  return (
    <ToastPrimitive.ToastTitle className={cn('text-ui leading-snug font-medium', className)} {...props} />
  )
}

function ToastDescription({
  className,
  ...props
}: React.ComponentProps<typeof ToastPrimitive.ToastDescription>) {
  return (
    <ToastPrimitive.ToastDescription
      className={cn('text-xs leading-snug text-muted-foreground', className)}
      {...props}
    />
  )
}

function ToastAction({
  className,
  render,
  ...props
}: React.ComponentProps<typeof ToastPrimitive.ToastAction>) {
  return (
    <ToastPrimitive.ToastAction
      render={render ?? <Button variant="outline" size="xs" />}
      className={cn('shrink-0', className)}
      {...props}
    />
  )
}

function ToastClose({
  className,
  children,
  render,
  ...props
}: React.ComponentProps<typeof ToastPrimitive.ToastClose>) {
  return (
    <ToastPrimitive.ToastClose
      aria-label="Close toast"
      render={render ?? <Button variant="ghost" size="icon-xs" />}
      className={cn("relative -me-1 shrink-0 after:absolute after:-inset-2 after:content-['']", className)}
      {...props}
    >
      {children ?? <XIcon aria-hidden="true" />}
    </ToastPrimitive.ToastClose>
  )
}

function ToastIcon({ type }: { type: string | undefined }) {
  let icon: React.ReactNode = null

  if (type === 'success') {
    icon = <SuccessIcon className="text-success-foreground" aria-hidden="true" />
  }

  if (type === 'info') {
    icon = <InfoIcon className="text-info-foreground" aria-hidden="true" />
  }

  if (type === 'warning') {
    icon = <WarningIcon className="text-warning-foreground" aria-hidden="true" />
  }

  if (type === 'error') {
    icon = <ErrorIcon className="text-destructive-foreground" aria-hidden="true" />
  }

  if (type === 'loading') {
    icon = <Spinner className="text-muted-foreground" aria-hidden="true" />
  }

  if (!icon) {
    return null
  }

  return (
    <span
      data-slot="toast-icon"
      className="shrink-0 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4"
    >
      {icon}
    </span>
  )
}

function Toaster({
  children,
  toaster = toast,
  ...props
}: Omit<React.ComponentProps<typeof ToastPrimitive.ToastRegion>, 'children'> & {
  children?: React.ReactNode
}) {
  return (
    <>
      {children}
      <ToastRegion toaster={toaster} {...props}>
        {(toastItem) => (
          <Toast>
            <ToastContent>
              <ToastIcon type={toastItem.type} />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <ToastTitle />
                <ToastDescription />
              </div>
              <ToastAction />
              <ToastClose />
            </ToastContent>
          </Toast>
        )}
      </ToastRegion>
    </>
  )
}

export {
  Toaster,
  Toast,
  ToastAction,
  ToastClose,
  ToastContent,
  ToastDescription,
  ToastRegion,
  ToastTitle,
  createToaster,
  toast,
}
