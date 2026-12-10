import type { PRNG } from './prng.ts'

export interface OrderRecord {
  id: number
  updated_at: string
  order_date: string
  amount: number
  status: 'paid' | 'pending' | 'refunded' | 'CORRUPT'
  note: string | null
  deleted: boolean
}

export interface CustomItem {
  id: number
  updated_at: string
  item_date: string
  val: number
  tag: string
  deleted: boolean
}

export interface DriftEvent {
  id: number
  updated_at: string
  extras: Record<string, unknown>
}

export interface LedgerEntry {
  id: number
  updated_at: string
  amount: number
  deleted: boolean
}

export interface DailyOrderRow {
  order_date: string
  order_count: number
  total_amount: number
  bad_status_count: number
}

const VALID_STATUSES = ['paid', 'pending', 'refunded'] as const
const DATES = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'] as const

function isoFromTick(tick: number): string {
  return new Date(Date.UTC(2026, 1, 1, 0, 0, 0) + tick * 1000).toISOString()
}

export class WorldOracle {
  readonly orders = new Map<number, OrderRecord>()
  readonly customItems = new Map<number, CustomItem>()
  readonly driftEvents = new Map<number, DriftEvent>()
  readonly ledgerA = new Map<number, LedgerEntry>()
  readonly ledgerB = new Map<number, LedgerEntry>()

  private tick = 100
  private nextOrderId = 1
  private nextCustomId = 1
  private nextEventId = 1
  private nextLedgerId = 1

  poisoned = false
  private readonly poisonedOrders = new Map<
    number,
    { amount: number; status: OrderRecord['status']; note: string | null }
  >()
  private driftPhase = 0

  nextTick(step = 10): number {
    this.tick += step
    return this.tick
  }

  seedInitial(rng: PRNG) {
    for (let i = 0; i < 10; i++) {
      const id = this.nextOrderId++
      const t = this.nextTick(rng.int(5, 30))
      this.orders.set(id, {
        id,
        updated_at: isoFromTick(t),
        order_date: rng.pick(DATES),
        amount: rng.int(10, 500),
        status: rng.pick(VALID_STATUSES),
        note: `init-${id}`,
        deleted: false,
      })
    }

    for (let i = 0; i < 8; i++) {
      const id = this.nextCustomId++
      const t = this.nextTick(rng.int(5, 30))
      this.customItems.set(id, {
        id,
        updated_at: isoFromTick(t),
        item_date: rng.pick(DATES),
        val: rng.int(1, 100),
        tag: `t${rng.int(1, 4)}`,
        deleted: false,
      })
    }

    for (let i = 0; i < 6; i++) {
      const id = this.nextEventId++
      const t = this.nextTick(rng.int(5, 30))
      this.driftEvents.set(id, {
        id,
        updated_at: isoFromTick(t),
        extras: {
          metric_a: rng.int(1, 50),
          flag_b: rng.bool(),
          maybe_c: null,
          when_d: rng.pick(DATES),
        },
      })
    }

    for (let i = 0; i < 6; i++) {
      const id = this.nextLedgerId++
      const t = this.nextTick(rng.int(5, 30))
      this.ledgerA.set(id, { id, updated_at: isoFromTick(t), amount: rng.int(10, 100), deleted: false })
      this.ledgerB.set(id, { id, updated_at: isoFromTick(t), amount: rng.int(10, 100), deleted: false })
    }
  }

  mutate(rng: PRNG, opts: { allowOutOfOrder?: boolean } = {}): Record<string, number> {
    const orders = this.mutateOrders(rng, opts.allowOutOfOrder ?? false)
    const custom = this.mutateCustomItems(rng)
    const eventsAdded = this.mutateEvents(rng)
    const ledgerAdded = this.mutateLedgers(rng)
    return { ...orders, ...custom, eventsAdded, ledgerAdded }
  }

  private mutateOrders(rng: PRNG, allowOutOfOrder: boolean) {
    let ordersAdded = 0
    let ordersUpdated = 0
    let ordersDeleted = 0

    const addOrders = rng.int(1, 4)
    for (let i = 0; i < addOrders; i++) {
      const id = this.nextOrderId++
      const t =
        allowOutOfOrder && rng.bool(0.3)
          ? Math.max(100, this.tick - rng.int(1, 45))
          : this.nextTick(rng.int(5, 40))
      this.orders.set(id, {
        id,
        updated_at: isoFromTick(t),
        order_date: rng.pick(DATES),
        amount: rng.int(10, 500),
        status: rng.pick(VALID_STATUSES),
        note: `ord-${id}-v1`,
        deleted: false,
      })
      ordersAdded++
    }

    const liveOrders = [...this.orders.values()].filter((o) => !o.deleted && !this.poisonedOrders.has(o.id))
    const updCount = Math.min(liveOrders.length, rng.int(0, 3))
    for (const ord of rng.shuffle(liveOrders).slice(0, updCount)) {
      const t = this.nextTick(rng.int(5, 40))
      ord.updated_at = isoFromTick(t)
      ord.amount = rng.int(10, 500)
      ord.status = rng.pick(VALID_STATUSES)
      if (rng.bool(0.35)) ord.order_date = rng.pick(DATES)
      ord.note = `ord-${ord.id}-t${t}`
      ordersUpdated++
    }

    if (liveOrders.length > 3 && rng.bool(0.5)) {
      const victim = rng.pick(liveOrders)
      victim.deleted = true
      victim.updated_at = isoFromTick(this.nextTick(rng.int(5, 25)))
      ordersDeleted++
    }

    return { ordersAdded, ordersUpdated, ordersDeleted }
  }

  private mutateCustomItems(rng: PRNG) {
    let customAdded = 0
    let customUpdated = 0
    let customDeleted = 0

    const addCustom = rng.int(1, 3)
    for (let i = 0; i < addCustom; i++) {
      const id = this.nextCustomId++
      const t = this.nextTick(rng.int(5, 30))
      this.customItems.set(id, {
        id,
        updated_at: isoFromTick(t),
        item_date: rng.pick(DATES),
        val: rng.int(1, 200),
        tag: `t${rng.int(1, 5)}`,
        deleted: false,
      })
      customAdded++
    }

    const liveCustom = [...this.customItems.values()].filter((c) => !c.deleted)
    for (const item of rng.shuffle(liveCustom).slice(0, rng.int(0, 2))) {
      const t = this.nextTick(rng.int(5, 30))
      item.updated_at = isoFromTick(t)
      item.val = rng.int(1, 200)
      item.tag = `u${t}`
      customUpdated++
    }
    if (liveCustom.length > 3 && rng.bool(0.5)) {
      const victim = rng.pick(liveCustom)
      victim.deleted = true
      victim.updated_at = isoFromTick(this.nextTick(rng.int(5, 25)))
      customDeleted++
    }

    return { customAdded, customUpdated, customDeleted }
  }

  private mutateEvents(rng: PRNG): number {
    this.driftPhase++
    const addEvents = rng.int(1, 3)
    for (let i = 0; i < addEvents; i++) {
      const id = this.nextEventId++
      const t = this.nextTick(rng.int(5, 30))
      const extras = this.buildDriftExtras(rng, this.driftPhase, id)
      this.driftEvents.set(id, { id, updated_at: isoFromTick(t), extras })
    }
    return addEvents
  }

  private mutateLedgers(rng: PRNG): number {
    const addLedger = rng.int(1, 2)
    for (let i = 0; i < addLedger; i++) {
      const id = this.nextLedgerId++
      const t = this.nextTick(rng.int(5, 20))
      this.ledgerA.set(id, { id, updated_at: isoFromTick(t), amount: rng.int(1, 100), deleted: false })
      this.ledgerB.set(id, { id, updated_at: isoFromTick(t), amount: rng.int(1, 100), deleted: false })
    }
    return addLedger
  }

  private buildDriftExtras(rng: PRNG, phase: number, id: number): Record<string, unknown> {
    if (phase === 1) {
      return {
        metric_a: rng.int(1, 50) + 0.5,
        maybe_c: rng.int(1, 20),
        new_col_p1: `hello-${id}`,
      }
    }
    if (phase === 2) {
      return {
        metric_a: `widened-str-${id}`,
        flag_b: `bool-now-str-${id}`,
        maybe_c: { nested: id, arr: [1, 2] },
        when_d: isoFromTick(this.tick),
        _synced_at: 'evil-synced-at',
        _deleted: 'not-a-bool',
        _sync_errors: 999,
        _sync_seq: 'seq-collision',
        _valid_from: 'vf-collision',
        _valid_to: 'vt-collision',
        _active: 'active-collision',
        _extra: { nested_extra: true },
      }
    }
    if (phase === 3) {
      return {
        when_d: `not-a-date-${id}`,
        metric_a: { now_json: id },
        [`dyn_${phase}_${id}`]: rng.bool() ? rng.int(1, 10) : [id, 'x'],
      }
    }
    return this.buildChaoticDriftExtras(rng, phase, id)
  }

  private buildChaoticDriftExtras(rng: PRNG, phase: number, id: number): Record<string, unknown> {
    const extras: Record<string, unknown> = {
      [`col_p${phase % 5}`]: rng.pick([id, id * 1.5, `v${id}`, { a: [id] }, null]),
    }
    if (rng.bool(0.7)) extras.metric_a = rng.pick([id, id + 0.25, `s${id}`, { k: id }, null])
    if (rng.bool(0.7)) extras.flag_b = rng.pick([true, false, `f${id}`, null])
    if (rng.bool(0.6)) extras.maybe_c = rng.pick([null, id, { p: phase }])
    if (rng.bool(0.5)) extras._synced_at = `collision-${phase}-${id}`
    if (rng.bool(0.5)) extras._deleted = rng.pick([true, false, 'yes'])
    return extras
  }

  injectPoison(rng: PRNG): { orderId: number; kind: string } {
    const live = [...this.orders.values()].filter((o) => !o.deleted)
    const target = rng.pick(live)
    if (!this.poisonedOrders.has(target.id)) {
      this.poisonedOrders.set(target.id, {
        amount: target.amount,
        status: target.status,
        note: target.note,
      })
    }
    const kind = rng.pick(['negative_amount', 'corrupt_status', 'null_note'] as const)
    target.updated_at = isoFromTick(this.nextTick(rng.int(10, 30)))
    if (kind === 'negative_amount') target.amount = -999999
    else if (kind === 'corrupt_status') target.status = 'CORRUPT'
    else target.note = null
    this.poisoned = true
    return { orderId: target.id, kind }
  }

  healPoison(rng: PRNG): number[] {
    const healed: number[] = []
    for (const [id, orig] of this.poisonedOrders) {
      const ord = this.orders.get(id)
      if (!ord) continue
      ord.amount = orig.amount
      ord.status = orig.status
      ord.note = orig.note
      ord.updated_at = isoFromTick(this.nextTick(rng.int(10, 30)))
      healed.push(id)
    }
    this.poisonedOrders.clear()
    this.poisoned = false
    return healed
  }

  expectedDailyOrders(): DailyOrderRow[] {
    const byDate = new Map<string, DailyOrderRow>()
    for (const order of this.orders.values()) {
      if (order.deleted) continue
      let row = byDate.get(order.order_date)
      if (!row) {
        row = { order_date: order.order_date, order_count: 0, total_amount: 0, bad_status_count: 0 }
        byDate.set(order.order_date, row)
      }
      row.order_count++
      row.total_amount += order.amount
      if (order.status === 'CORRUPT' || order.note === null) row.bad_status_count++
    }
    return [...byDate.values()].sort((a, b) => a.order_date.localeCompare(b.order_date))
  }

  expectedOrdersSummary(): { total_days: number; grand_total: number; total_orders: number } {
    const daily = this.expectedDailyOrders()
    return {
      total_days: daily.length,
      grand_total: daily.reduce((sum, row) => sum + row.total_amount, 0),
      total_orders: daily.reduce((sum, row) => sum + row.order_count, 0),
    }
  }
}
