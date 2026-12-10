import { ErrorIcon } from '~/components/icons'
import { Component, type ReactNode } from 'react'

import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'

interface TabErrorBoundaryProps {
  resetKey: string
  children: ReactNode
}

interface TabErrorBoundaryState {
  error: Error | null
  failedKey: string | null
}

export class TabErrorBoundary extends Component<TabErrorBoundaryProps, TabErrorBoundaryState> {
  override state: TabErrorBoundaryState = { error: null, failedKey: null }

  static getDerivedStateFromError(error: Error): Partial<TabErrorBoundaryState> {
    return { error }
  }

  static getDerivedStateFromProps(
    props: TabErrorBoundaryProps,
    state: TabErrorBoundaryState,
  ): TabErrorBoundaryState | null {
    if (!state.error) return null
    if (state.failedKey === null) return { error: state.error, failedKey: props.resetKey }
    if (state.failedKey !== props.resetKey) return { error: null, failedKey: null }
    return null
  }

  override render() {
    if (!this.state.error) return this.props.children
    return (
      <Empty className="h-full">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ErrorIcon />
          </EmptyMedia>
          <EmptyTitle>Something went wrong in this tab</EmptyTitle>
          <EmptyDescription>{this.state.error.message}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" onClick={() => this.setState({ error: null, failedKey: null })}>
            Retry
          </Button>
        </EmptyContent>
      </Empty>
    )
  }
}
