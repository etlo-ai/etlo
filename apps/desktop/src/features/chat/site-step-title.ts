import type { AgentUIMessage, SiteToolName } from '~/lib/engine'
import { plural } from '~/lib/format'

type ToolPart = Extract<AgentUIMessage['parts'][number], { type: `tool-${string}` }>

export type SiteStepPart = Extract<ToolPart, { type: `tool-${SiteToolName}` }>

function pageOf(url: string | undefined) {
  if (!url || !URL.canParse(url)) return 'the site'
  const parsed = new URL(url)
  return `${parsed.host}${parsed.pathname}`
}

export function siteStepTitle(part: SiteStepPart, running: boolean) {
  const done = part.state === 'output-available' && !part.preliminary
  switch (part.type) {
    case 'tool-open_site': {
      if (done) {
        const opened = `Opened ${part.output.page ?? pageOf(part.input.url)}`
        return `${opened}, staying on ${part.output.hosts.join(', ')}`
      }
      return `${running ? 'Opening' : "Couldn't open"} ${pageOf(part.input?.url)}`
    }
    case 'tool-wait_for_sign_in':
      if (done) return `You clicked Done on ${part.output.page ?? 'the site'}`
      return running ? 'Waiting for you to sign in' : 'Stopped waiting for you to sign in'
    case 'tool-go_to_page':
      if (done) return `Went to ${part.output.page ?? pageOf(part.input.url)}`
      return `${running ? 'Going to' : "Couldn't go to"} ${pageOf(part.input?.url)}`
    case 'tool-click_on_page': {
      const what = part.input?.selector ?? '…'
      if (done) return `Clicked ${what}, now on ${part.output.page ?? 'the site'}`
      return `${running ? 'Clicking' : "Didn't click"} ${what}`
    }
    case 'tool-scroll_page':
      if (!done) return running ? 'Scrolling the page' : "Couldn't scroll the page"
      return `Scrolled ${part.output.atEnd ? 'to the end of' : 'down'} ${part.output.page ?? 'the page'}`
    case 'tool-list_requests':
      if (!done) return running ? 'Reading the requests' : "Couldn't read the requests"
      return `Read ${plural(part.output.total, 'request')} on ${part.output.page ?? 'the page'}`
    case 'tool-read_response':
      if (!done) return running ? 'Reading a response' : "Couldn't read the response"
      return `Read the response to ${part.output.method} ${pageOf(part.output.url)}`
    case 'tool-read_page': {
      const selector = part.input?.selector
      if (!done) return running ? `Reading ${selector ?? 'the page'}` : "Couldn't read the page"
      return `Read ${selector ? `${selector} on` : 'all of'} ${part.output.page ?? 'the page'}`
    }
  }
}
