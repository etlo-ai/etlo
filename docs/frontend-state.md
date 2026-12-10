# Front-end state (judgment calls)

Mechanical bans (`etlo/no-component-state`, `etlo/no-react-in-stores`, `etlo/keymap-owner`, `no-restricted-globals`, `etlo/query-keys-registry`) are enforced by oxlint. Follow these design judgment calls:

## Store design
- **Plain method stores (`createStore` + `useStore` / `useLocalStore`):** Default for small UI state, forms, search/filter state, and fields. Deduplicate no-op publishes so unchanged state does not notify subscribers.
- **Reducer stores (`createEffectStore` / `useEffectStore` + `*-reducer.ts`):** Use for multi-step state machines and declared side effects. Events are facts (`asked`, `session-opened`), never instructions to set state. Side effects are data (`exec`); handlers make one call and dispatch the outcome.
- **Derived values are pure functions** exported beside the store or reducer, never duplicated in state or computed inline in JSX.

## Lifetimes & encapsulation
- **Module scope** for state that should outlive a view (navigation, layout, history/data filters, chat threads).
- **Component scope** (`useLocalStore`, `useEffectStore`) only when state must reset on unmount (secret fields, confirmation dialogs, ephemeral popovers).
- **Large or shared stores stay private** in their module and expose sliced read hooks via `useSelector(store, select, isEqual)`.

## React Query boundary
- `useQuery` and `useMutation` own server data, `isPending`, `error`, retries, and SSE invalidation (`staleTime: Infinity` globally). Never copy query/mutation pending, error, or data into a store.
- Put post-unmount work (cache writes, critical failure toasts) in `useMutation` options; put view-local outcome reactions in `mutate` callbacks or store promise handlers.
