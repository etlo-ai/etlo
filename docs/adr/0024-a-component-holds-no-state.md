# A component holds no state: state lives in a store, and where the store is made decides how long it lives

Desktop UI components hold no React state or effects: `etlo/no-component-state` bans `useState`, `useReducer`,
`useEffect` and `useLayoutEffect` outside the design system, store/hook primitives, tests and a shrinking legacy list.
Simple UI/form state lives in plain method stores; complex state machines and declared side effects live in pure
reducers inside effect stores. We chose this over keeping component-local `useState`/`useEffect` because moving every
piece of state into a store makes its lifetime an explicit, visible decision: a module- or app-level store outlives
views, while a component-created store lives and dies with its view, and all state logic becomes unit-testable outside
React.

## Considered options

- **Reducers for decisions, `useState` for "presentation", `useEffect` for bridging**: left two kinds of state outside
  stores and invited recurring case-by-case debates over what counts as "presentation".
- **Plain `no-restricted-imports` on `react`**: cannot hold legacy files at a shrinking call count during migration and
  misses `React.useState` namespace calls.
- **Forcing every small store through effect stores and banning whole-store reads**: tried and dropped — added heavy
  ceremony to simple form/field stores without improving clarity. Instead, large shared stores stay module-private
  behind sliced read hooks, while small single-purpose stores are read directly.
- **Allowing `useLayoutEffect` for DOM work**: tried and dropped — in practice it was used to sync props into stores
  rather than measure DOM; callback refs, mount subscriptions and the central keymap handle DOM/lifecycle hooks
  instead, while `useRef` stays allowed for DOM handles.

## Consequences

- The legacy exemption list in `.oxlintrc.json` may only shrink; no new file or higher count is allowed.
- Every store hook supplies a server snapshot so static trust-screen rendering works uniformly.
