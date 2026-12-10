import { tool } from 'ai'
import { z } from 'zod'
import { SYNCING_GUIDE } from './sync-tools.ts'
import { THEMES_GUIDE } from './theme-tools.ts'

export type GuideTopic = 'syncing' | 'themes'

const GUIDE_TEXT: Record<GuideTopic, string> = {
  syncing: SYNCING_GUIDE,
  themes: THEMES_GUIDE,
}

export function guidesPrompt(topics: readonly GuideTopic[]): string | undefined {
  if (topics.length === 0) return undefined
  return `On-demand guides: call read_guide({ topic }) for detailed instructions on: ${topics.join(', ')}.`
}

export function readGuideTopic(topic: string, allowed: readonly GuideTopic[]) {
  if (!(allowed as readonly string[]).includes(topic)) {
    const available = allowed.length > 0 ? allowed.join(', ') : 'none'
    throw new Error(`Guide topic "${topic}" is not available here. Available topics: ${available}.`)
  }
  const key = topic as GuideTopic
  return { topic: key, text: GUIDE_TEXT[key] }
}

export function guideTools(allowed: readonly [GuideTopic, ...GuideTopic[]]) {
  const topicEnum = z.enum(allowed)
  return {
    read_guide: tool({
      description: `Load a detailed operational guide on demand. Available topics in this session: ${allowed.join(', ')}.`,
      inputSchema: z.object({
        topic: topicEnum.describe(`Guide topic to load (${allowed.join(', ')})`),
      }),
      execute: async ({ topic }) => readGuideTopic(topic, allowed),
    }),
  }
}

export function guideToolsForTopics(topics: readonly GuideTopic[]): Partial<ReturnType<typeof guideTools>> {
  const [first, ...rest] = topics
  if (first === undefined) return {}
  return guideTools([first, ...rest])
}

export const GUIDE_TOOLS = ['read_guide'] as const satisfies readonly (keyof ReturnType<typeof guideTools>)[]
