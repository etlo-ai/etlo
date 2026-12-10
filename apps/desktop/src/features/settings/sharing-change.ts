import type { SharingRequest } from '~/lib/desktop'

export const setupFollowsSharing = (request: SharingRequest, version: { setup: boolean }): boolean =>
  request.enabled && version.setup
