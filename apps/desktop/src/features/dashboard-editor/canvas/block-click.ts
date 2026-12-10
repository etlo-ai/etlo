import { TOOLBAR } from '~/features/dashboard/text/live-value-context'

const CLICKS_OF_THEIR_OWN = `[data-editor-chrome], ${TOOLBAR}`

export const clickSelectsBlock = (target: Element) => target.closest(CLICKS_OF_THEIR_OWN) === null
