import { createHash } from 'node:crypto'
import { connectorFormat, connectorReference } from '@etlo/connector-sdk/declarative'
import { CONNECTOR_AUTHORING_GUIDE } from './connector-instructions.ts'
import { SCRAPING_GUIDE } from './site-tools.ts'

const SCRAPING_TOPIC = {
  topic: 'scraping',
  about:
    'Browser-transport scrapers: site inspection workflow, sign-in, primary keys, required fields, POST/scriptHost approvals, and repair',
} as const

let formatValue: string | undefined

export function connectorFormatValue() {
  formatValue ??= createHash('sha256').update(connectorFormat()).digest('hex').slice(0, 16)
  return formatValue
}

export function referenceTopics() {
  return [...connectorReference().topics.map((topic) => topic.topic), SCRAPING_TOPIC.topic]
}

export function connectorReferencePart(topic: string | undefined) {
  const reference = connectorReference()
  if (topic === undefined) {
    const topics = [
      ...reference.topics.map(({ topic: name, about }) => ({ topic: name, about })),
      SCRAPING_TOPIC,
    ]
    return {
      format: connectorFormatValue(),
      core: reference.core,
      guide: CONNECTOR_AUTHORING_GUIDE,
      topics,
    }
  }
  if (topic === SCRAPING_TOPIC.topic) {
    return { format: connectorFormatValue(), topic: SCRAPING_TOPIC.topic, text: SCRAPING_GUIDE }
  }
  const part = reference.topics.find((candidate) => candidate.topic === topic)
  if (!part) throw new Error(`Unknown topic "${topic}". Topics: ${referenceTopics().join(', ')}.`)
  return { format: connectorFormatValue(), topic, text: part.text }
}

export interface FormatRefusal {
  saved: false
  needsFormat: string
}

export function formatRefusal(format: string | undefined): FormatRefusal | null {
  if (format === connectorFormatValue()) return null
  const why =
    format === undefined
      ? 'Nothing was saved: a save carries the format value.'
      : 'Nothing was saved: the connector format has changed since that format value.'
  return {
    saved: false,
    needsFormat: `${why} Load the connector format with connector_reference first, then save again with the format value it returns.`,
  }
}
