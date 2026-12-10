interface AskedBlock {
  id: string
  title?: string
  sql?: string
}

const GROUPED_DEALS = /^select (\w+), (.+) from (models\.deals)( where .+?)? group by .+?( order by .+)?$/is

const DEAL_BREAKDOWNS = ['stage', 'owner', 'team', 'country']

const NOTE = /<context>([\s\S]*?)<\/context>/

export function whyStep(userText: string) {
  const note = NOTE.exec(userText)?.[1] ?? ''
  if (!/^why (is|was) /i.test(userText.replace(NOTE, '').trim())) return undefined
  const widget = /the widget "[^"]+"(?: \("[^"]+"\))?/.exec(note)?.[0] ?? 'no widget'
  const point = /^The clicked point is .*$/m.exec(note)?.[0] ?? 'No point was clicked.'
  return { text: `This mock runs no query, so it gives no cause. It was asked about ${widget}. ${point}` }
}

export function exploreChange(block: AskedBlock, request: string) {
  const grouped = GROUPED_DEALS.exec(block.sql ?? '')
  if (!grouped) return undefined
  const [, group, measures, table, where = '', order = ''] = grouped
  const name = block.title ?? block.id
  const rows = `select * from ${table}${where}`
  if (/state its rows/.test(request)) {
    return {
      set: { rows, sql: `select ${group}, ${measures} from rows group by ${group}${order}` },
      done: `"${name}" states its rows now: a point has rows behind it, and a value can be kept.`,
    }
  }
  if (/offer a breakdown/.test(request)) {
    const breakdowns = DEAL_BREAKDOWNS.filter((column) => column !== group).map((column) => ({ column }))
    return {
      set: {
        rows,
        sql: `select ${group}, {{breakdown}} as split, ${measures} from rows group by all${order}`,
        series: 'split',
        breakdowns,
      },
      done: `"${name}" offers a breakdown now, by ${breakdowns.map((entry) => entry.column).join(', ')}.`,
    }
  }
  return undefined
}
