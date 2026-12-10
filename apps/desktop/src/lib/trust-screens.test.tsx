import { afterAll, describe, expect, test } from 'bun:test'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { resolveTheme, type Theme } from '@etlo/theme'
import type { SourceOverview } from '~/lib/engine'
import { backdropDrawing } from '~/lib/theme'
import { drawnThemeCss } from '~/lib/theme-css'
import { TRUST_SCREEN_ATTRIBUTE, beyondColors, type TrustScreenKind } from '~/lib/trust-screens'

Object.assign(globalThis, {
  window: {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  },
  location: new URL('http://127.0.0.1:4317/'),
})
afterAll(() => {
  Reflect.deleteProperty(globalThis, 'window')
  Reflect.deleteProperty(globalThis, 'location')
})
const { ConfirmDeleteDialog } = await import('~/components/confirm-delete-dialog')
const { AuthShell } = await import('~/features/auth/auth-shell')
const { ConfirmHosts } = await import('~/features/connectors/option-picker')
const { HostsLine } = await import('~/features/connectors/field-status')
const { RemoveFilterConfirmation } = await import('~/features/dashboard-editor/settings/filter-settings')
const { DeleteSourceDialog } = await import('~/features/data/sources/delete-source-dialog')
const { WebsiteReach } = await import('~/features/data/database/website-reach')
const { HostKeyTrust } = await import('~/features/data/database/host-key-trust')
const { ApiKeyRow } = await import('~/features/settings/agent-section')
const { MembersSection, RemoveMemberDialog } = await import('~/features/settings/members-section')
const { DeleteDialog } = await import('~/features/settings/your-themes')

const GLASS: Theme = {
  version: 1,
  workingOut: 1,
  id: 'glass',
  name: 'Glass',
  seeds: { accent: '#c2603a', contrast: 50 },
  light: {
    seeds: { background: '#fbf7f1' },
    colors: {},
    backdrop: {
      gradient: {
        angle: 135,
        stops: [
          { color: '#1d3557', at: 0 },
          { color: '#e07a5f', at: 100 },
        ],
      },
      blur: 12,
      tint: 70,
    },
  },
  css: '[data-slot="sidebar"] { display: none }',
}
const BACKDROP = resolveTheme(GLASS, 'light').backdrop

function cssDrawn(beyond: ReturnType<typeof beyondColors>) {
  return drawnThemeCss(GLASS, { localPage: true, switchedOn: true, beyond })
}

function declared(markup: string): string[] {
  return [...markup.matchAll(new RegExp(`${TRUST_SCREEN_ATTRIBUTE}="([a-z-]+)"`, 'g'))].map(
    (match) => match[1]!,
  )
}

function drawn(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })
  return renderToStaticMarkup(<QueryClientProvider client={client}>{element}</QueryClientProvider>)
}

function offWhileShown(markup: string) {
  const beyond = beyondColors(declared(markup).length > 0)
  return { backdrop: backdropDrawing(BACKDROP, undefined, beyond), css: cssDrawn(beyond) }
}

interface TrustScreenCase {
  screen: string
  kind: TrustScreenKind
  where: string
  draw: () => ReactElement
}

const SOURCE = { id: 'src_1', name: 'Stripe' } as SourceOverview
function noop() {}

const TRUST_SCREENS: TrustScreenCase[] = [
  {
    screen: 'confirming a host: the line under a source’s settings',
    kind: 'confirm-host',
    where:
      'Add source, a source’s settings, a connector’s test settings and adding from the community, while the settings give a whole address',
    draw: () => <HostsLine hosts={['api.example.com']} />,
  },
  {
    screen: 'confirming a host: before a picker loads its options from it',
    kind: 'confirm-host',
    where: 'a field whose options load from a typed address, in the same forms',
    draw: () => <ConfirmHosts hosts={['api.example.com']} loads="options" onConfirm={noop} />,
  },
  {
    screen: "confirming a host and port: before the table picker lists a database's tables",
    kind: 'confirm-host',
    where: 'Add source and a source’s settings, for a database connector',
    draw: () => <ConfirmHosts hosts={['db.example.com:5432']} loads="tables" onConfirm={noop} />,
  },
  {
    screen: "accepting a bastion's SSH host key, the first time or once it changed",
    kind: 'accept-host-key',
    where:
      'the connection test in Add source, and Bastion key in the settings of a source reached through an SSH tunnel',
    draw: () => (
      <HostKeyTrust
        hostKey={{ host: 'bastion.example.com:22', fingerprint: 'SHA256:new', accepted: 'SHA256:old' }}
        pending={false}
        onAccept={noop}
      />
    ),
  },
  {
    screen: 'approving script hosts',
    kind: 'approve-requests',
    where: 'adding a website source, and a website source’s settings',
    draw: () => <WebsiteReach reach={{ scriptHosts: ['cdn.example.com'], posts: [] }} />,
  },
  {
    screen: 'approving requests',
    kind: 'approve-requests',
    where: 'the same, for a website stream that sends a POST',
    draw: () => (
      <WebsiteReach
        reach={{
          scriptHosts: [],
          posts: [{ stream: 'orders', path: '/api/search', reads: 'the orders list' }],
        }}
      />
    ),
  },
  {
    screen: 'sign-in',
    kind: 'sign-in',
    where:
      'never in the local app’s page, which shows "the engine refused this app’s credential" instead (App.tsx); it is drawn in a browser tab and a remote engine’s page, where no backdrop is',
    draw: () => (
      <AuthShell trust="sign-in" title="Sign in">
        form
      </AuthShell>
    ),
  },
  {
    screen: 'setup',
    kind: 'setup',
    where: 'the local app’s page once sharing is turned on and the engine has no owner yet',
    draw: () => (
      <AuthShell trust="setup" title="Create the owner account">
        form
      </AuthShell>
    ),
  },
  {
    screen: 'accepting an invitation',
    kind: 'accept-invitation',
    where:
      'never in the local app’s page: an invitation link opens in a browser tab or a remote engine’s page, where no backdrop is; it declares itself for the day it is',
    draw: () => (
      <AuthShell trust="accept-invitation" title="Join this workspace">
        form
      </AuthShell>
    ),
  },
  {
    screen: 'members',
    kind: 'members',
    where:
      'Settings > Members, on an engine with accounts; removing a member and cancelling an invitation are not confirmed today, so the section as a whole is the screen',
    draw: () => <MembersSection />,
  },
  {
    screen: 'the agent’s API key',
    kind: 'agent-api-key',
    where: 'Settings > Agent, a provider run with an API key',
    draw: () => (
      <ApiKeyRow
        provider={
          { id: 'anthropic', label: 'Anthropic', hasApiKey: false } as Parameters<
            typeof ApiKeyRow
          >[0]['provider']
        }
        saving={false}
        error={undefined}
        onSave={() => Promise.resolve()}
      />
    ),
  },
  {
    screen: 'delete confirmations: a dashboard and a connector',
    kind: 'delete-confirmation',
    where: 'a dashboard’s menu in the sidebar, and a connector in Connectors',
    draw: () => (
      <ConfirmDeleteDialog
        open
        onOpenChange={noop}
        title="Delete Sales pipeline?"
        description="It goes from the project."
        action="Delete dashboard"
        pending={false}
        onConfirm={noop}
      />
    ),
  },
  {
    screen: 'delete confirmations: a source',
    kind: 'delete-confirmation',
    where: 'a source in Data',
    draw: () => (
      <DeleteSourceDialog source={SOURCE} dashboards={[]} open onOpenChange={noop} onDeleted={noop} />
    ),
  },
  {
    screen: 'delete confirmations: a theme',
    kind: 'delete-confirmation',
    where: 'Settings > Appearance > Themes, a theme’s Delete…',
    draw: () => <DeleteDialog name="Harbor" onClose={noop} onDelete={noop} />,
  },
  {
    screen: 'delete confirmations: a member',
    kind: 'delete-confirmation',
    where: 'Settings > Members, a member’s Remove',
    draw: () => (
      <RemoveMemberDialog name="Ada Lovelace" open onOpenChange={noop} pending={false} onConfirm={noop} />
    ),
  },
  {
    screen: 'delete confirmations: a filter that widgets read',
    kind: 'delete-confirmation',
    where: 'the dashboard editor, removing a filter',
    draw: () => <RemoveFilterConfirmation label="Region" readers={[]} onCancel={noop} onRemove={noop} />,
  },
]

describe('the switch', () => {
  test('with no trust screen shown, a theme’s backdrop and its CSS are drawn', () => {
    expect(BACKDROP).toBeDefined()
    expect(backdropDrawing(BACKDROP, undefined, beyondColors(false))).toMatchObject({ blurPx: 12 })
    expect(cssDrawn(beyondColors(false))).toBe(GLASS.css)
  })

  test('while a trust screen is shown, the backdrop and theme CSS are off for the whole window', () => {
    expect(beyondColors(true)).toEqual({ backdrop: false, css: false })
    expect(backdropDrawing(BACKDROP, undefined, beyondColors(true))).toBeUndefined()
    expect(cssDrawn(beyondColors(true))).toBeUndefined()
  })

  test('a closed delete confirmation is no trust screen', () => {
    const closed = drawn(
      <ConfirmDeleteDialog
        open={false}
        onOpenChange={noop}
        title="Delete?"
        description=""
        action="Delete"
        pending={false}
        onConfirm={noop}
      />,
    )
    expect(declared(closed)).toEqual([])
  })

  test('a website source that asks for nothing to be approved shows no trust screen', () => {
    expect(declared(drawn(<WebsiteReach reach={{ scriptHosts: [], posts: [] }} />))).toEqual([])
  })
})

describe('every trust screen, drawn while a backdrop and theme CSS are on', () => {
  for (const { screen, kind, where, draw } of TRUST_SCREENS) {
    test(`${screen} (${where}) turns the backdrop and theme CSS off`, () => {
      const markup = drawn(draw())
      expect(declared(markup)).toContain(kind)
      expect(offWhileShown(markup)).toEqual({ backdrop: undefined, css: undefined })
    })
  }

  test('every kind of trust screen the spec lists has a case', () => {
    const kinds: TrustScreenKind[] = [
      'confirm-host',
      'accept-host-key',
      'approve-requests',
      'sign-in',
      'setup',
      'accept-invitation',
      'members',
      'agent-api-key',
      'delete-confirmation',
    ]
    expect([...new Set(TRUST_SCREENS.map((entry) => entry.kind))].sort()).toEqual(kinds.sort())
  })
})
