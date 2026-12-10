import type { ExtractedPage, SelectorExtraction } from './connector.ts'

interface ExtractionRoot {
  querySelector(selector: string): ExtractionElement | null
  querySelectorAll(selector: string): ArrayLike<ExtractionElement>
}

interface ExtractionElement extends ExtractionRoot {
  getAttribute(name: string): string | null
  textContent: string | null
}

export function extractFrom(
  document: ExtractionRoot,
  extraction: SelectorExtraction,
  pageUrl: string,
): ExtractedPage {
  const link = extraction.next === undefined ? null : document.querySelector(extraction.next)
  const href = link?.getAttribute('href')
  const next = href ? new URL(href, pageUrl).href : null
  if (extraction.jsonScript !== undefined) {
    const parse = (el: ExtractionElement | null): unknown => {
      const raw = el?.textContent?.trim()
      if (!raw) return null
      try {
        return JSON.parse(raw) as unknown
      } catch {
        return null
      }
    }
    const json = extraction.jsonScript.all
      ? Array.from(document.querySelectorAll(extraction.jsonScript.selector), parse).filter(
          (entry) => entry !== null,
        )
      : parse(document.querySelector(extraction.jsonScript.selector))
    return { items: [], json, next }
  }
  const textOf = (element: ExtractionElement) => (element.textContent ?? '').replace(/\s+/g, ' ').trim()
  const fields = extraction.fields ?? {}
  const items =
    extraction.items === undefined
      ? []
      : Array.from(document.querySelectorAll(extraction.items), (item) => {
          const record: Record<string, string | string[] | null> = {}
          for (const [name, field] of Object.entries(fields)) {
            if (field.all) {
              const matched =
                field.selector === '' ? [item] : Array.from(item.querySelectorAll(field.selector))
              record[name] = matched
                .map((el) => (field.attribute === undefined ? textOf(el) : el.getAttribute(field.attribute)))
                .filter((value): value is string => value !== null && value !== '')
            } else {
              const element = field.selector === '' ? item : item.querySelector(field.selector)
              if (!element) {
                record[name] = null
              } else {
                record[name] =
                  field.attribute === undefined ? textOf(element) : element.getAttribute(field.attribute)
              }
            }
          }
          return record
        })
  return { items, next }
}
