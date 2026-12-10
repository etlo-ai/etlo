import { defineConnector, type StreamSchema } from '@etlo/connector-sdk'

const EPOCH = Date.parse('2025-09-01T00:00:00Z')
const DEAL_INTERVAL_MS = 90 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const PAGE_SIZE = 500

const OWNERS = [
  ['Ada Lovelace', 'Enterprise'],
  ['Grace Hopper', 'Enterprise'],
  ['Alan Turing', 'Mid-market'],
  ['Katherine Johnson', 'Mid-market'],
  ['Linus Torvalds', 'SMB'],
  ['Margaret Hamilton', 'SMB'],
  ['Tim Berners-Lee', 'SMB'],
  ['Barbara Liskov', 'Mid-market'],
] as const

const INDUSTRIES = ['Software', 'Retail', 'Healthcare', 'Finance', 'Manufacturing', 'Media']
const COUNTRIES = ['US', 'UK', 'DE', 'DK', 'FR', 'NL', 'SE']
const COMPANY_COUNT = 300
const OPEN_STAGES = ['appointment', 'qualified', 'proposal', 'negotiation'] as const

function mulberry32(seed: number) {
  let t = (seed + 0x6d2b79f5) | 0
  return () => {
    t = (t + 0x6d2b79f5) | 0
    let r = Math.imul(t ^ (t >>> 15), 1 | t)
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
}

function dealAt(index: number, now: number) {
  const rand = mulberry32(index * 7919)
  const createdAt = EPOCH + index * DEAL_INTERVAL_MS
  const amount = Math.round(Math.exp(7.5 + rand() * 3.5) / 10) * 10
  const ownerId = 1 + Math.floor(rand() * OWNERS.length)
  const companyId = 1 + Math.floor(rand() * COMPANY_COUNT)

  const outcome = rand()
  const finalStage = outcome < 0.3 ? 'closed_won' : outcome < 0.78 ? 'closed_lost' : 'stalled'
  const stagesReached =
    finalStage === 'closed_won' ? OPEN_STAGES.length : 1 + Math.floor(rand() * OPEN_STAGES.length)

  const initial = { at: createdAt, stage: OPEN_STAGES[0] }
  const events: { at: number; stage: string }[] = [initial]
  let at = createdAt
  for (const stage of OPEN_STAGES.slice(1, stagesReached)) {
    at += (1 + rand() * 14) * DAY_MS
    events.push({ at, stage })
  }
  if (finalStage !== 'stalled') {
    at += (1 + rand() * 10) * DAY_MS
    events.push({ at, stage: finalStage })
  }

  const current = events.filter((event) => event.at <= now).at(-1) ?? initial
  const isClosed = current.stage.startsWith('closed')
  return {
    id: String(index + 1),
    name: `Deal #${index + 1}`,
    company_id: String(companyId),
    owner_id: String(ownerId),
    amount,
    stage: current.stage,
    is_closed: isClosed,
    is_won: current.stage === 'closed_won',
    created_at: new Date(createdAt).toISOString(),
    closed_at: isClosed ? new Date(current.at).toISOString() : null,
    updated_at: new Date(current.at).toISOString(),
  }
}

const streams: StreamSchema[] = [
  {
    name: 'owner',
    primaryKey: ['id'],
    syncMode: 'snapshot',
    columns: { id: 'VARCHAR', name: 'VARCHAR', email: 'VARCHAR', team: 'VARCHAR' },
  },
  {
    name: 'company',
    primaryKey: ['id'],
    syncMode: 'snapshot',
    columns: {
      id: 'VARCHAR',
      name: 'VARCHAR',
      industry: 'VARCHAR',
      country: 'VARCHAR',
      employees: 'BIGINT',
    },
  },
  {
    name: 'deal',
    primaryKey: ['id'],
    syncMode: 'incremental',
    cursorField: 'updated_at',
    columns: {
      id: 'VARCHAR',
      name: 'VARCHAR',
      company_id: 'VARCHAR',
      owner_id: 'VARCHAR',
      amount: 'DOUBLE',
      stage: 'VARCHAR',
      is_closed: 'BOOLEAN',
      is_won: 'BOOLEAN',
      created_at: 'TIMESTAMP',
      closed_at: 'TIMESTAMP',
      updated_at: 'TIMESTAMP',
    },
  },
]

export interface DemoOptions {
  historyMs?: number
  pageLatencyMs?: number
}

const CORAL = '#C95A3C'

const DEMO_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100" fill="${CORAL}"/>
<g fill="#fff" transform="translate(50 50) scale(0.82) translate(-50 -50)">
<circle cx="65" cy="37" r="9.5"/>
<path d="M49 71.5C49 61 56 53 65 53C74 53 81 61 81 71.5C81 75.2 78.2 78 74.5 78H55.5C51.8 78 49 75.2 49 71.5Z"/>
<circle cx="41" cy="33" r="13.5" stroke="${CORAL}" stroke-width="4"/>
<path d="M17 72.5C17 59 27.5 49 41 49C54.5 49 65 59 65 72.5C65 77 61.4 80 57 80H25C20.6 80 17 77 17 72.5Z" stroke="${CORAL}" stroke-width="4" stroke-linejoin="round"/>
</g>
</svg>`

export function demoConnector({ historyMs, pageLatencyMs = 25 }: DemoOptions = {}) {
  return defineConnector({
    id: 'demo',
    name: 'Demo CRM',
    version: '0.1.0',
    description: 'Sample CRM data that changes over time',
    hosts: [],
    icon: DEMO_ICON,
    configFields: [],

    async discover() {
      return streams
    },

    async *read(ctx, { stream, state }) {
      if (stream.name === 'owner') {
        yield {
          type: 'records',
          records: OWNERS.map(([name, team], i) => ({
            id: String(i + 1),
            name,
            email: `${(name.split(' ')[0] ?? name).toLowerCase()}@example.com`,
            team,
          })),
        }
        return
      }

      if (stream.name === 'company') {
        const records = Array.from({ length: COMPANY_COUNT }, (_, i) => {
          const rand = mulberry32(100_000 + i)
          return {
            id: String(i + 1),
            name: `Company ${i + 1}`,
            industry: INDUSTRIES[Math.floor(rand() * INDUSTRIES.length)],
            country: COUNTRIES[Math.floor(rand() * COUNTRIES.length)],
            employees: Math.round(Math.exp(2 + rand() * 7)),
          }
        })
        yield { type: 'records', records }
        return
      }

      const now = Date.now()
      const cursor = (state as { cursor?: string } | undefined)?.cursor
      const since = cursor ? Date.parse(cursor) : 0
      const count = Math.floor((now - EPOCH) / DEAL_INTERVAL_MS) + 1
      const first =
        historyMs === undefined ? 0 : Math.max(0, Math.ceil((now - historyMs - EPOCH) / DEAL_INTERVAL_MS))

      const changed = []
      for (let i = first; i < count; i++) {
        const deal = dealAt(i, now)
        if (Date.parse(deal.updated_at) >= since) changed.push(deal)
      }
      changed.sort((a, b) => a.updated_at.localeCompare(b.updated_at) || Number(a.id) - Number(b.id))
      ctx.log(`${changed.length} deals changed since ${cursor ?? 'the beginning'}`)

      for (let offset = 0; offset < changed.length; offset += PAGE_SIZE) {
        ctx.signal.throwIfAborted()
        const page = changed.slice(offset, offset + PAGE_SIZE)
        if (pageLatencyMs > 0) await new Promise((resolve) => setTimeout(resolve, pageLatencyMs))
        yield { type: 'records', records: page }
        const last = page.at(-1)
        if (last) yield { type: 'checkpoint', state: { cursor: last.updated_at } }
      }
    },
  })
}

export default demoConnector()
