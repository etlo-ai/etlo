import { useMount } from '~/lib/effect-store'
import { enterTrustScreen, TRUST_SCREEN_ATTRIBUTE, type TrustScreenKind } from '~/lib/trust-screens'

export function TrustScreen({ kind }: { kind: TrustScreenKind }) {
  useMount(enterTrustScreen)
  return <template {...{ [TRUST_SCREEN_ATTRIBUTE]: kind }} />
}
