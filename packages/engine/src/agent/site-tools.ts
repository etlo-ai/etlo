import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'

export function siteTools(engine: Engine, principal: Principal, thread: string | undefined) {
  const chat = () => {
    if (thread === undefined) {
      throw new Error('A site opens in a chat thread, beside the chat: there is none here.')
    }
    return thread
  }
  return {
    open_site: tool({
      description:
        'Open a website in a browser view the user watches beside the chat, to build a scraper for it: the ' +
        "connector's test session, under its hosts, or the URL's host alone before the connector is saved; the " +
        'hosts are fixed as it opens, and hosts in the answer names them. Give the id of the connector you are ' +
        'building, saved or not yet. Closes the site this chat opened before. Answers where the page ended up: a ' +
        'sign-in page means wait_for_sign_in.',
      inputSchema: z.object({
        connector: z.string().describe('The id of the connector you are building'),
        url: z.string().describe("The page's full URL, on the site's own host"),
      }),
      execute: ({ connector, url }) => engine.openSite(principal, chat(), connector, url),
    }),

    wait_for_sign_in: tool({
      description:
        'Show the open page to the user to sign in to the site themselves, and wait until they click Done. Use it ' +
        'when the site shows a sign-in page; tell the user first. You never type a password or answer a CAPTCHA.',
      inputSchema: z.object({}),
      execute: (_input, { abortSignal }) =>
        engine.inspectSite(principal, chat(), { op: 'wait_for_sign_in' }, abortSignal),
    }),

    go_to_page: tool({
      description: "Load a page of the open site by its URL, within the connector's hosts.",
      inputSchema: z.object({ url: z.string() }),
      execute: ({ url }) => engine.inspectSite(principal, chat(), { op: 'navigate', url }),
    }),

    click_on_page: tool({
      description:
        'Click a link or a pagination control (a page number, next, previous, more) on the open page, by CSS ' +
        'selector. Refused for form fields, buttons of a form and any other control, so inspecting changes nothing.',
      inputSchema: z.object({ selector: z.string() }),
      execute: ({ selector }) => engine.inspectSite(principal, chat(), { op: 'click', selector }),
    }),

    scroll_page: tool({
      description: 'Scroll the open page down by a screen, for a page that loads more as it scrolls.',
      inputSchema: z.object({}),
      execute: () => engine.inspectSite(principal, chat(), { op: 'scroll' }),
    }),

    list_requests: tool({
      description:
        "The page loads and fetch/XHR requests the open page made since it loaded (its own scripts' JSON requests " +
        'included), with method, URL (its query by parameter names only), status, content type and size, and the ' +
        'ones the network rules refused, with why. No headers: read one response with read_response. Scripts, ' +
        'images, styles, fonts and media that loaded are only counted, as are requests past what fits.',
      inputSchema: z.object({}),
      execute: () => engine.inspectSite(principal, chat(), { op: 'requests' }),
    }),

    read_response: tool({
      description: 'Read the body of one request list_requests listed, by its id, cut at 20,000 characters.',
      inputSchema: z.object({ request: z.string().describe('The id list_requests gave') }),
      execute: ({ request }) => engine.inspectSite(principal, chat(), { op: 'response', request }),
    }),

    read_page: tool({
      description:
        'Read the open page as markup without scripts, styles or form values, or only the elements a CSS ' +
        'selector matches, cut at 20,000 characters: what you pick selectors from.',
      inputSchema: z.object({ selector: z.string().optional().describe('Leave out for the whole page') }),
      execute: ({ selector }) =>
        engine.inspectSite(
          principal,
          chat(),
          selector === undefined ? { op: 'read' } : { op: 'read', selector },
        ),
    }),
  }
}

export const SITE_TOOLS = [
  'open_site',
  'wait_for_sign_in',
  'go_to_page',
  'click_on_page',
  'scroll_page',
  'list_requests',
  'read_response',
  'read_page',
] as const satisfies readonly (keyof ReturnType<typeof siteTools>)[]

export type SiteToolName = keyof ReturnType<typeof siteTools>

export const SCRAPING = `Websites (scrapers):
- For website-only data, load connector_reference({ topic: "scraping" }) + browser, sign_in, page_extraction first; inspect via open_site/wait_for_sign_in/go_to_page/click_on_page/scroll_page/list_requests/read_response/read_page (never ask passwords or solve CAPTCHAs).`

export const SCRAPING_GUIDE = `Websites (scrapers):
- Build a scraper (transport: "browser") when data is only on a website. Load connector_reference topics browser, sign_in, and page_extraction before saving.
- Open the site with open_site(connector, url); the user watches beside the chat. On a sign-in page, tell the user to sign in there and click Done, then call wait_for_sign_in. Never ask for passwords.
- Inspect before writing: navigate to the data pages, follow pagination with click_on_page/scroll_page, then call list_requests and read_response. Prefer replaying the page's JSON fetch/XHR requests; fall back to CSS selectors (read_page + stream page) only when no request returns the data.
- Pick a primaryKey from a site record id; only if none exists, compute one in computed via $hash(record.date & '|' & record.amount) and tell the user which fields. Set stream.required to non-key columns every record must have so site redesigns fail as needs repair instead of landing empty columns.
- Declare read-only POST requests (search, GraphQL) in stream.posts with why they only read, and external script hosts in browser.scriptHosts. You cannot approve either — tell the user which and why, and that they approve them in Data › Add source or source settings.
- test_connector runs in the signed-in session and records response shapes for drift detection; add_source then adopts that session.
- On a Fix with agent repair turn (failed as needs repair), open the stream's page, find what changed, fix the stream with save_stream, test it, and tell the user to sync again. Repair only when asked like this.
- Say plainly when a site can't be scraped (CAPTCHA on every page, canvas/image-only data, or form-submission-only data) instead of retrying.`
