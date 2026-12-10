import type { ResyncOf } from '~/lib/engine'

export interface ResyncWording {
  title: string
  reads: string
  keeps: string
}

const KEEPS =
  'The tables keep their rows while it reads. Once the read completes, a table in merge mode marks the rows it ' +
  'didn’t return deleted. If the resync fails or is stopped, the next sync carries on with it.'

export function resyncWording(sourceName: string, of: ResyncOf): ResyncWording {
  if (of === 'the source') {
    return {
      title: `Resync ${sourceName} from scratch?`,
      reads:
        `Every stream of ${sourceName} that is on drops its saved cursor and is read again in full, from its ` +
        'start: everything it holds, not only what changed. That can take as long as the first sync did.',
      keeps: KEEPS,
    }
  }
  return {
    title: `Resync ${of.stream} from scratch?`,
    reads:
      `${of.stream} drops its saved cursor and is read again in full, from its start: everything it holds, not ` +
      'only what changed. That can take as long as its first sync did.',
    keeps: KEEPS,
  }
}
