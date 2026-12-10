import type { ReactNode } from 'react'
import { Logo } from '~/components/logo'
import { TrustScreen } from '~/components/trust-screen'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '~/components/ui/card'
import { Field, FieldDescription, FieldLabel } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { DisconnectAction, EmbeddedDragStrip } from '~/features/shell/embedded-bar'
import type { TrustScreenKind } from '~/lib/trust-screens'

interface AuthShellProps {
  title: string
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  trust?: TrustScreenKind
}

export function AuthShell({ title, description, children, footer, trust }: AuthShellProps) {
  return (
    <div className="bg-background relative flex h-svh flex-col items-center justify-center gap-4 p-6">
      {trust && <TrustScreen kind={trust} />}
      <EmbeddedDragStrip />
      <Card className="w-full max-w-sm [--card-spacing:--spacing(6)]">
        <CardHeader>
          <Logo className="mb-2 size-8" />
          <CardTitle role="heading" aria-level={1}>
            {title}
          </CardTitle>
          {description && <CardDescription>{description}</CardDescription>}
        </CardHeader>
        <CardContent>{children}</CardContent>
        {footer && <CardFooter className="text-muted-foreground gap-1 text-xs">{footer}</CardFooter>}
      </Card>
      <DisconnectAction />
    </div>
  )
}

interface AuthFieldProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  type?: 'text' | 'email' | 'password'
  autoComplete?: string
  placeholder?: string
  autoFocus?: boolean
  description?: string
}

export function AuthField({
  id,
  label,
  value,
  onChange,
  type = 'text',
  autoComplete,
  placeholder,
  autoFocus,
  description,
}: AuthFieldProps) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        type={type}
        value={value}
        required
        autoComplete={autoComplete}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(event) => onChange(event.target.value)}
      />
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  )
}
