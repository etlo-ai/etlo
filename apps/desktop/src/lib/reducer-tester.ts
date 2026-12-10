import type { EffectReducer, Typed } from '~/lib/effect-store'

export function reducerTester<State, Event, Declared extends Typed>(
  reducer: EffectReducer<State, Event, Declared>,
  initialState: State,
) {
  let state = initialState
  const effects: Declared[] = []
  const tester = {
    send: (...events: Event[]) => {
      for (const event of events) state = reducer(state, event, (effect) => void effects.push(effect))
      return tester
    },
    state: () => state,
    effects: () => [...effects],
  }
  return tester
}
