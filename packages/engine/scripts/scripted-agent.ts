import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { LanguageModelSource } from '../src/agent/model-runtime.ts'
import { exploreChange, whyStep } from './scripted-explore.ts'

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
}

type Step = { note?: string; tool?: string; input?: unknown; text?: string }

const SCRIPT: Step[] = [
  { note: 'Checking which tables have owners and outcomes.', tool: 'list_tables', input: {} },
  {
    note: 'Confirming each deal has exactly one owner before aggregating.',
    tool: 'run_query',
    input: {
      sql: 'select count(*) as deals, count(distinct id) as ids, count(owner) as with_owner\nfrom models.deals',
    },
  },
  {
    note: 'Building a quarterly owner model so the chart and any follow-ups share one definition.',
    tool: 'save_model',
    input: {
      name: 'owner_quarters',
      sql: "select owner, year(local_time(closed_at)) || '-Q' || quarter(local_time(closed_at)) as quarter,\n  count(*) as closed,\n  count(*) filter (where is_won) as won,\n  count(*) filter (where is_won) / count(*) as win_rate,\n  coalesce(sum(amount) filter (where is_won), 0) as won_amount\nfrom models.deals\nwhere is_closed\ngroup by all",
    },
  },
  {
    tool: 'save_dashboard',
    input: {
      id: 'owner_performance',
      title: 'Owner performance',
      description: 'Win rate and won revenue per owner, by quarter.',
      currency: 'USD',
      blocks: [
        {
          id: 'win_rate_qtd',
          title: 'Win rate, this quarter',
          type: 'kpi',
          format: 'percent',
          width: 'third',
          columns: { previous: { label: 'vs last quarter' } },
          sql: 'with q as (select quarter, sum(won) / sum(closed) as rate from models.owner_quarters group by 1)\nselect (select rate from q order by quarter desc limit 1) as value,\n  (select rate from q order by quarter desc limit 1 offset 1) as previous',
        },
        {
          id: 'won_qtd',
          title: 'Won, this quarter',
          type: 'kpi',
          format: 'currency',
          width: 'third',
          columns: { previous: { label: 'vs last quarter' } },
          sql: 'with q as (select quarter, sum(won_amount) as won from models.owner_quarters group by 1)\nselect (select won from q order by quarter desc limit 1) as value,\n  (select won from q order by quarter desc limit 1 offset 1) as previous',
        },
        {
          id: 'lost_qtd',
          title: 'Lost deals, this quarter',
          type: 'kpi',
          format: 'number',
          width: 'third',
          lowerIsBetter: true,
          columns: { previous: { label: 'vs last quarter' } },
          sql: 'with q as (select quarter, sum(closed - won) as lost from models.owner_quarters group by 1)\nselect (select lost from q order by quarter desc limit 1) as value,\n  (select lost from q order by quarter desc limit 1 offset 1) as previous',
        },
        {
          id: 'win_rate_by_owner',
          title: 'Win rate by owner',
          type: 'line',
          x: 'quarter',
          y: 'win_rate',
          series: 'owner',
          format: 'percent',
          curve: 'linear',
          width: 'two_thirds',
          yAxis: { min: 0, max: 0.7 },
          referenceLines: [{ value: 0.4, label: 'Target 40%' }],
          sql: 'select quarter, owner, win_rate from models.owner_quarters order by quarter, owner',
        },
        {
          id: 'outcomes',
          title: 'Closed deals by outcome',
          type: 'pie',
          x: 'outcome',
          y: 'deals',
          format: 'number',
          columns: { Won: { color: 'chart-2' }, Lost: { color: 'chart-5' } },
          sql: "select case when is_won then 'Won' else 'Lost' end as outcome, count(*) as deals from models.deals where is_closed group by 1 order by 1 desc",
        },
        {
          id: 'outcomes_by_quarter',
          title: 'Won vs lost by quarter',
          type: 'bar',
          x: 'quarter',
          y: 'deals',
          series: 'outcome',
          stacked: true,
          format: 'number',
          columns: { Won: { color: 'chart-2' }, Lost: { color: 'chart-5' } },
          sql: "select year(local_time(closed_at)) || '-Q' || quarter(local_time(closed_at)) as quarter, case when is_won then 'Won' else 'Lost' end as outcome, count(*) as deals\nfrom models.deals where is_closed group by all order by 1, 2 desc",
        },
        {
          id: 'won_share_by_owner',
          title: 'Share of won revenue by owner',
          type: 'area',
          x: 'quarter',
          y: 'won_amount',
          series: 'owner',
          stacked: 'percent',
          sql: 'select quarter, owner, won_amount from models.owner_quarters order by quarter, owner',
        },
      ],
    },
  },
  {
    text: 'I added an **Owner performance** dashboard: quarter-over-quarter KPIs, win rate by owner against a 40% target, and won vs lost.\n\n- *Win rate* = closed-won deals ÷ all closed deals (won + lost), by the quarter a deal closed.\n- It reads from a new `models.owner_quarters` model, so follow-up questions use the same definition.',
  },
]

interface DraftBlock {
  id: string
  type: string
  title?: string
  sql?: string
  x?: string
  y?: string | string[]
  referenceLines?: unknown[]
}

interface PromptMessage {
  role: string
  content: string | { type: string; text?: string }[]
}

function latestRequest(prompt: PromptMessage[]) {
  return latestUserText(prompt)
    .replace(/<context>[\s\S]*?<\/context>/, '')
    .toLowerCase()
}

function latestUserText(prompt: PromptMessage[]) {
  const last = prompt.findLast((message) => message.role === 'user')?.content ?? ''
  return Array.isArray(last) ? last.map((part) => part.text ?? '').join('\n') : last
}

function scriptStep(call: number): Step {
  return SCRIPT[call % SCRIPT.length] ?? { text: '' }
}

function goalIn(request: string) {
  const match = /(?:goal|target)\D*([\d.,]+)\s*(k|m)?/.exec(request)
  if (!match || match[1] === undefined) return undefined
  const scale = { k: 1e3, m: 1e6 }[match[2] as 'k' | 'm'] ?? 1
  return Number(match[1].replace(/,/g, '')) * scale
}

function goalChange(block: DraftBlock, name: string, goal: number) {
  if (block.type === 'kpi') {
    return {
      set: { goal },
      done: `"${name}" has a goal of ${goal.toLocaleString('en-US')}, drawn under the number.`,
    }
  }
  const referenceLines = [...(block.referenceLines ?? []), { value: goal, label: 'Goal' }]
  return { set: { referenceLines }, done: `"${name}" has a goal line at ${goal.toLocaleString('en-US')}.` }
}

function editorChange(block: DraftBlock, request: string) {
  const name = block.title ?? block.id
  const goal = goalIn(request)
  if (/\bbars?\b/.test(request)) return { set: { type: 'bar' }, done: `"${name}" is a bar chart now.` }
  if (goal !== undefined) return goalChange(block, name, goal)
  if (/colou?rs?|palette/.test(request)) {
    return { set: { palette: 'sunset' }, done: `"${name}" is drawn in the sunset palette now.` }
  }
  if (/weekly|by week/.test(request) && block.sql?.includes("'month'")) {
    const sql = block.sql.replaceAll("'month'", "'week'").replaceAll("'%Y-%m'", "'%Y-%m-%d'")
    return { set: { sql }, done: `"${name}" buckets by week now.` }
  }
  return undefined
}

function summarySentences(blocks: DraftBlock[]) {
  const compared = blocks.filter((block) => block.type === 'kpi' && block.sql?.includes('.previous:'))
  const ranked = blocks.find(
    (block) =>
      block.type === 'bar' && block.x && typeof block.y === 'string' && /desc\s*$/i.test(block.sql ?? ''),
  )
  const [lead, next] = compared
  if (!lead) return []
  const sentences = [
    `**${lead.title}** is {{${lead.id}.value}}, {{${lead.id}.change}} vs {{${lead.id}.comparison}}, over {{period}}.`,
  ]
  if (next) sentences.push(`${next.title} moved {{${next.id}.change}} to {{${next.id}.value}}.`)
  if (ranked) {
    sentences.push(
      `${ranked.title}: {{${ranked.id}.${ranked.x}: first}} leads with {{${ranked.id}.${ranked.y}: first}}.`,
    )
  }
  return sentences
}

function summaryStep(blocks: DraftBlock[], call: number): Step {
  const sentences = summarySentences(blocks)
  if (sentences.length === 0) {
    return { text: 'This dashboard has no KPI with a comparison period to summarize; add one first.' }
  }
  if (call > 0) {
    return {
      text: 'I added a summary at the top. Its numbers are live values, so they follow the filters and stay true after the next sync.',
    }
  }
  const block = { id: 'summary', type: 'text', markdown: sentences.join(' ') }
  return {
    note: 'Writing a summary whose numbers read the widgets on this dashboard.',
    tool: 'add_block',
    input: { block, before: blocks[0]?.id },
  }
}

function parseDraftContext(prompt: PromptMessage[]) {
  const note = /<context>([\s\S]*?)<\/context>/.exec(latestUserText(prompt))?.[1] ?? ''
  const draft = /The draft as this message was sent:\n(.*)/.exec(note)?.[1] ?? '{"blocks":[]}'
  const blocks = (JSON.parse(draft) as { blocks: DraftBlock[] }).blocks
  const selected = /The selected block is "([^"]+)"/.exec(note)?.[1]
  return { blocks, selected }
}

function addFilterStep(filter: string, call: number): Step {
  const label = filter.charAt(0).toUpperCase() + filter.slice(1)
  if (call > 0) return { text: `Added a "${label}" filter; no widget reads it yet.` }
  const input = { filter: { id: filter, label, type: 'text' } }
  return { note: 'Adding the filter to the draft.', tool: 'set_filter', input }
}

function editorStep(prompt: PromptMessage[], call: number): Step {
  const { blocks, selected } = parseDraftContext(prompt)
  const request = latestRequest(prompt)
  if (/summari[sz]e/.test(request)) return summaryStep(blocks, call)
  const filter = /add a filter for (\w+)/.exec(request)?.[1]
  if (filter) return addFilterStep(filter, call)
  const block = blocks.find((candidate) => candidate.id === selected) ?? blocks.find((b) => b.type !== 'text')
  const change = block && (exploreChange(block, request) ?? editorChange(block, request))
  if (!block || !change) {
    return {
      text: 'In this mock I understand "show as bars", "add a goal of 10M" and "make this weekly"; widgets can\'t do the rest here yet.',
    }
  }
  if (call > 0) return { text: change.done }
  return { note: 'Changing it in the draft.', tool: 'update_block', input: { id: block.id, set: change.set } }
}

const NIGHT_THEME = {
  version: 1,
  workingOut: 1,
  id: 'nightshade',
  name: 'Nightshade',
  seeds: { accent: '#bd93f9', contrast: 50 },
  light: { seeds: { background: '#f8f6fc', accent: '#7c4dce' }, colors: {} },
  dark: { seeds: { background: '#282a36' }, colors: {} },
  radius: 6,
}

const WARM_ACCENT = '#d9772b'

function themeInUse(prompt: PromptMessage[]) {
  const json = /The app is drawn \w+, in the theme "[^"]*"[^:]*: (\{.*\})/.exec(latestUserText(prompt))?.[1]
  return json ? (JSON.parse(json) as Record<string, unknown>) : undefined
}

function warmer(theme: Record<string, unknown>) {
  const variant = (held: unknown) => {
    if (!held) return undefined
    const { seeds, colors } = held as { seeds: Record<string, unknown>; colors: Record<string, unknown> }
    const { accent: _accent, ...rest } = seeds
    const warmed = { ...colors, primary: WARM_ACCENT, 'sidebar-primary': WARM_ACCENT, ring: WARM_ACCENT }
    return { seeds: rest, colors: 'primary' in colors ? warmed : colors }
  }
  const seeds = { ...(theme.seeds as object), accent: WARM_ACCENT }
  return { ...theme, seeds, light: variant(theme.light), dark: variant(theme.dark) }
}

const CAPITALS_CSS = `[data-slot="widget-title"] {
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--primary);
}

[data-slot="chart-grid"] {
  stroke-dasharray: 2 4;
}`

function warmerThemeStep(inUse: Record<string, unknown>, call: number): Step {
  if (call > 0) {
    return { text: 'Here is your theme with a warmer accent. Keep it if you like it, or undo it.' }
  }
  return {
    note: 'Warming the accent of the theme in use.',
    tool: 'propose_theme',
    input: { theme: warmer(inUse) },
  }
}

function capitalsThemeStep(inUse: Record<string, unknown>, call: number): Step {
  if (call === 0) {
    return {
      note: 'Loading the theme reference for its published names.',
      tool: 'theme_reference',
      input: {},
    }
  }
  if (call === 1) {
    return {
      note: 'Only CSS can set titles in capitals: adding a few rules by published name.',
      tool: 'propose_theme',
      input: { theme: { ...inUse, css: CAPITALS_CSS } },
    }
  }
  return {
    text: "Your theme now carries a little CSS: widget titles in capitals in the accent's color, and a dotted chart grid. You can read it on the card. I can't see the result, so tell me how it looks.",
  }
}

function themeStep(prompt: PromptMessage[], call: number): Step | undefined {
  const request = latestRequest(prompt)
  const inUse = themeInUse(prompt)
  if (/warmer/.test(request) && inUse) return warmerThemeStep(inUse, call)
  if (/capitals/.test(request) && inUse) return capitalsThemeStep(inUse, call)
  if (!/\btheme\b|look like|the app'?s look/.test(request)) return undefined
  if (call === 0) return { note: 'Loading the theme reference.', tool: 'theme_reference', input: {} }
  if (call === 1) {
    return { note: 'Proposing a dark purple theme.', tool: 'propose_theme', input: { theme: NIGHT_THEME } }
  }
  return { text: 'Here is Nightshade, drawn as a preview. Keep it if you like it, or undo it.' }
}

const DEAL_HOURS_SQL =
  'select hour(local_time(closed_at)) as hour_of_day,\n  count(*) as closed,\n  count(*) filter (where is_won) as won\nfrom models.deals\nwhere is_closed\ngroup by 1\norder by 1'

const HOURS_DASHBOARD = {
  id: 'deal_hours',
  title: 'Deals by hour',
  description: 'When in the day deals close, on the project clock.',
  blocks: [
    {
      id: 'closed_by_hour',
      title: 'Closed by hour of day',
      type: 'bar',
      x: 'hour_of_day',
      y: 'closed',
      sql: 'select hour_of_day, closed from models.deal_hours order by 1',
    },
    {
      id: 'latest_closed',
      title: 'Latest closed deals',
      type: 'table',
      sql: 'select name as deal, owner, amount, local_time(closed_at) as closed_at from models.deals where is_closed order by closed_at desc limit 20',
    },
  ],
}

function systemText(prompt: PromptMessage[]) {
  const system = prompt.find((message) => message.role === 'system')?.content
  return typeof system === 'string' ? system : ''
}

function dealHoursAfterSyncStep(call: number): Step {
  if (call === 0) {
    return {
      note: 'Counting closed deals per hour of the day, on fresh data.',
      tool: 'save_model',
      input: { name: 'deal_hours', sql: DEAL_HOURS_SQL },
    }
  }
  if (call === 1) return { tool: 'sync_source', input: { sourceId: 'demo' } }
  if (call === 2) return { tool: 'sync_status', input: { sourceId: 'demo' } }
  if (call === 3) return { tool: 'save_dashboard', input: HOURS_DASHBOARD }
  return {
    text: 'I synced the Demo CRM and added **Deals by hour** from a new `models.deal_hours` model.',
  }
}

function projectTimezoneStep(prompt: PromptMessage[], call: number): Step | undefined {
  const request = latestRequest(prompt)
  if (/(hour of (the )?day|by hour).*sync/.test(request)) return dealHoursAfterSyncStep(call)
  if (/hour of (the )?day|by hour/.test(request)) {
    if (call === 0) {
      return {
        note: 'Counting closed deals per hour of the day on the project clock.',
        tool: 'save_model',
        input: { name: 'deal_hours', sql: DEAL_HOURS_SQL },
      }
    }
    if (call === 1) return { tool: 'save_dashboard', input: HOURS_DASHBOARD }
    return {
      text: 'I added **Deals by hour**: closed deals per hour of the day from a new `models.deal_hours` model, and the latest closed deals with their close time. Both read the time on the project clock.',
    }
  }
  if (!/time ?zone/.test(request)) return undefined
  const system = systemText(prompt)
  const timezone = /the project timezone is ([^,\s]+)/.exec(system)?.[1] ?? 'unknown'
  const where = /The project timezone is set in ([^.]+)\./.exec(system)?.[1] ?? 'Settings'
  return {
    text: `The project timezone is ${timezone}, and every day here starts at midnight there. I can't change it: it is set in ${where}.`,
  }
}

const DEALS_FROM_5K_SQL = `select d.id, d.name, d.amount, d.stage, d.is_closed, d.is_won, d.created_at, d.closed_at, d.updated_at,
  o.name as owner, o.team, c.name as company, c.industry, c.country
from demo.deal d
left join demo.owner o on o.id = d.owner_id
left join demo.company c on c.id = d.company_id
where d.amount >= 5000`

const DEALS_WITHOUT_AMOUNT_SQL = DEALS_FROM_5K_SQL.replace('d.amount, ', '').replace(
  '\nwhere d.amount >= 5000',
  '',
)

function dealsModelStep(prompt: PromptMessage[], call: number): Step | undefined {
  const request = latestRequest(prompt)
  if (/drop the amount/.test(request)) {
    if (call === 0) {
      return {
        note: 'Dropping the amount column from the deals model.',
        tool: 'save_model',
        input: { name: 'deals', sql: DEALS_WITHOUT_AMOUNT_SQL },
      }
    }
    return { text: 'The deals model no longer has an amount column.' }
  }
  if (!/small deals|deals under/.test(request)) return undefined
  if (call === 0) {
    return {
      note: 'Leaving deals under $5,000 out of the deals model, which every sales widget reads.',
      tool: 'save_model',
      input: { name: 'deals', sql: DEALS_FROM_5K_SQL },
    }
  }
  return {
    text: 'The deals model now leaves out deals under $5,000, so the Sales pipeline counts only the larger ones.',
  }
}

function chunksOf(step: Step) {
  const chunks: unknown[] = [{ type: 'stream-start', warnings: [] }]
  if (step.note) {
    chunks.push(
      { type: 'reasoning-start', id: 'r' },
      ...step.note.split(' ').map((word) => ({ type: 'reasoning-delta', id: 'r', delta: `${word} ` })),
      { type: 'reasoning-end', id: 'r' },
    )
  }
  if (step.tool) {
    chunks.push({
      type: 'tool-call',
      toolCallId: crypto.randomUUID(),
      toolName: step.tool,
      input: JSON.stringify(step.input),
    })
  }
  if (step.text) {
    chunks.push(
      { type: 'text-start', id: 't' },
      ...step.text.split(/(?<= )/).map((word) => ({ type: 'text-delta', id: 't', delta: word })),
      { type: 'text-end', id: 't' },
    )
  }
  chunks.push({
    type: 'finish',
    finishReason: { unified: step.tool ? 'tool-calls' : 'stop', raw: undefined },
    usage,
  })
  return chunks
}

export function scriptedAgent(): LanguageModelSource {
  let calls = 0
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      const offered = (name: string) => options.tools?.some((tool) => tool.name === name) === true
      const prompt = options.prompt as PromptMessage[]
      const call = calls++
      const theming = offered('propose_theme') ? themeStep(prompt, call) : undefined
      const timezone = offered('update_block') ? undefined : projectTimezoneStep(prompt, call)
      const dealsModel = offered('update_block') ? undefined : dealsModelStep(prompt, call)
      const why = offered('update_block') ? undefined : whyStep(latestUserText(prompt))
      const step =
        theming ??
        why ??
        timezone ??
        dealsModel ??
        (offered('update_block') ? editorStep(prompt, call) : scriptStep(call))
      return {
        stream: simulateReadableStream({
          chunks: chunksOf(step) as never[],
          initialDelayInMs: 600,
          chunkDelayInMs: 30,
        }),
      }
    },
  })
  return async () => {
    calls = 0
    return model
  }
}
