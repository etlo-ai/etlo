type DeclarativeSdk = typeof import('@etlo/connector-sdk/declarative')
type CommunitySdk = typeof import('@etlo/connector-sdk/community')

let declarativeSdk: Promise<DeclarativeSdk> | null = null
let communitySdk: Promise<CommunitySdk> | null = null

export function loadDeclarativeSdk(): Promise<DeclarativeSdk> {
  declarativeSdk ??= import('@etlo/connector-sdk/declarative')
  return declarativeSdk
}

export function loadCommunitySdk(): Promise<CommunitySdk> {
  communitySdk ??= import('@etlo/connector-sdk/community')
  return communitySdk
}
