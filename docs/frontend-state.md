# Front-end state

How state lives in `apps/desktop/src/` (ADR 0024). Components hold no state or effects: `etlo/no-component-state`
refuses `useState`, `useReducer`, `useEffect` and `useLayoutEffect` outside `components/ui`, tests, and the explicit
allowlist of low-level bridge primitives in `.oxlintrc.json` (with a shrinking `heldAt` list for legacy
`useLayoutEffect` sites). Page-level keyboard listeners are owned solely by `~/lib/keymap` (`etlo/keymap-owner`).

## Two store shapes

Every store is a plain `.ts` module with no React import, tested directly without rendering components.

### 1. Plain method stores (small UI state, forms, fields)

Use `createStore` (`~/lib/store`) and read the whole snapshot with `useStore` (`~/lib/effect-store`). See
`apps/desktop/src/features/settings/secret-field-store.ts`:

```ts
export function createSecretField() {
  let latestSave = 0
  return createStore('', (_read, publish) => ({
    edit: (value: string) => publish(value),
    submit: <Value>(value: Value, send: (value: Value) => Promise<unknown>) => {
      const save = ++latestSave
      void send(value).then(
        () => {
          if (save === latestSave) publish('')
        },
        () => {},
      )
    },
  }))
}
```

```tsx
const field = useLocalStore(createSecretField)
const token = useStore(field)
```

A plain method store can also own a small DOM observer via a React 19 callback ref (`observe: (el) => () => void`, as
in `apps/desktop/src/features/dashboard/filters/sticky-filter-bar-store.ts`), routing the observer through
`~/lib/browser.ts` so tests inject it instead of patching globals.

### 2. Reducer stores (complex state machines and declared side effects)

Use `createEffectStore` or `useEffectStore` (`~/lib/effect-store`) with a pure `*-reducer.ts`:

- **Events are facts** (`asked`, `session-opened`), never instructions to set state.
- **Reducers are deterministic:** never read the clock, randomness or the DOM; pass those values on the event.
- **Derived values are pure functions** exported beside the store or reducer, never duplicated in state or computed
  inline in JSX.
- **Side effects are data:** declare them with `exec` and execute them in handlers that each make one call and
  dispatch the outcome as an event. Return a cleanup function for subscriptions or timers. Pass static `handlers` to
  `createEffectStore` for module-level effect stores instead of hand-rolling an effect loop inside `createStore`.
- **No stateless effect stores:** `createEffectStore` and `useEffectStore` reject `State` of `null` or `undefined` at
  compile time. For mount/unmount lifecycle subscriptions with no state, use `useMount` (`~/lib/effect-store`), React 19
  callback refs (`ref={store.observe}`), or `useKeymap` (`~/lib/keymap`) for keyboard shortcuts.

## Store lifetimes and encapsulation

- **Module / root scope (`createStore`, `createEffectStore`)** — default for state that should outlive a view
  (navigation, layout, panel widths, data-view tabs/filters/widths, chat threads).
- **Component scope (`useLocalStore`, `useEffectStore`)** — only when state must reset on unmount (secret fields,
  confirmation dialogs, ephemeral popovers).
- **Large or shared stores stay private** in their module and expose sliced or domain-specific read hooks built on
  `useSelector(store, select, isEqual)` (`features/shell/shell.ts`, `features/chat/chat-threads.ts`), so leaf views
  never subscribe to the whole shared store. Small single-purpose stores are read directly with `useStore(store)`.

## React Query boundary

- `createQueryClient` (`~/lib/query-client.ts`) sets `staleTime: Infinity` globally because engine SSE events drive
  invalidation; a query that must refetch on mount sets `staleTime: 0` explicitly.
- `useQuery` and `useMutation` own server data, cache keys, `isPending`, `error`, retries and engine-event
  invalidation. Never copy query/mutation pending, error or data into a store; stores hold client state and outcome
  decisions (such as clearing a draft on success and keeping it on failure).
- Put work that must run even after unmount (cache writes, critical failure toasts) in `useMutation`'s own options;
  put view-local outcome reactions in `mutate`'s callbacks or the store's `submit` promise handler.
- A callback that branches on an error/answer to pick a toast or next move calls a pure, tested helper function.

## Allowed timer hooks and browser adapters

`useDebouncedValue` (`~/hooks/use-debounced-value.ts`) and `useDelayedFlag` (`~/hooks/use-delayed-flag.ts`) are the
shared hooks for value debouncing and delayed boolean flags (slow-reload spinners, deferred skeletons); reuse them
rather than writing a new timer effect or syncing a prop through `useLayoutEffect`.

For stores and utilities in `features/`, route timers and DOM observers through `~/lib/browser.ts` (`scheduleTimeout`,
`observeResize`, `createResizeHub`, `observeIntersection`) and accept them as injectable defaults so tests never
monkey-patch `globalThis` (`no-restricted-globals` enforces this boundary).
