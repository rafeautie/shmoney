// Pairs a pending row the bank stopped reporting with the transaction that
// replaced it. SimpleFIN gives no link between the two (a charge often posts
// under a new id), so the pairing is by content. Sync then rewrites the pending
// row in place with the replacement's bank fields, and everything the user put
// on it (category, delete, transfer pair, action-log history) stays on the row.

export interface StoredPending {
  id: number
  amount: number
  description: string
  /** transacted_at, or 0 when the bank gave none */
  date: number
}

export interface IncomingCandidate {
  simplefinId: string
  amount: number
  description: string
  /** posted, falling back to transacted_at; 0 when neither is known */
  date: number
}

const DAY = 86_400
// a charge posts a few days after its authorization; allow a day of clock skew before
const DAYS_BEFORE = 1
const DAYS_AFTER = 14
/** How long after its date a pending row can still find the charge that replaced it */
export const PENDING_SETTLE_WINDOW_SECONDS = DAYS_AFTER * DAY
// tips and fuel holds settle above the authorized amount
const AMOUNT_TOLERANCE = 0.25
const MIN_SIMILARITY = 0.5

const NOISE = new Set([
  'pending',
  'pos',
  'debit',
  'credit',
  'purchase',
  'card',
  'authorization',
  'auth'
])

function tokens(description: string): Set<string> {
  return new Set(
    description
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      // card suffixes, store numbers and dates differ between the two versions
      .filter((t) => t.length > 1 && !/\p{N}/u.test(t) && !NOISE.has(t))
  )
}

/** Shared words over the shorter description's words: 1 when one contains the other. */
export function descriptionSimilarity(a: string, b: string): number {
  const ta = tokens(a)
  const tb = tokens(b)
  if (ta.size === 0 || tb.size === 0) return 0
  let shared = 0
  for (const t of ta) if (tb.has(t)) shared++
  return shared / Math.min(ta.size, tb.size)
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

function score(
  p: StoredPending,
  c: IncomingCandidate,
  exactOnly: boolean
): { score: number; similar: boolean } | null {
  if (p.amount === 0 || Math.sign(p.amount) !== Math.sign(c.amount)) return null
  if (exactOnly && p.amount !== c.amount) return null
  const dated = p.date > 0 && c.date > 0
  if (dated) {
    const days = (c.date - p.date) / DAY
    if (days < -DAYS_BEFORE || days > DAYS_AFTER) return null
  }
  const exact = p.amount === c.amount
  const drift = Math.abs(c.amount - p.amount) / Math.abs(p.amount)
  if (!exact && drift > AMOUNT_TOLERANCE) return null
  const similarity = descriptionSimilarity(p.description, c.description)
  const similar = similarity >= MIN_SIMILARITY
  // a changed amount, or an undated side that can't be placed in the window,
  // needs the description to vouch for it. An exact amount stands alone only
  // when it's the sole candidate (checked by the caller)
  if ((!exact || !dated) && !similar) return null
  const distance = dated ? Math.abs(c.date - p.date) / DAY : DAYS_AFTER
  return { score: (exact ? 2 : 1 - drift) + similarity - distance / 100, similar }
}

/**
 * One-to-one pairing of vanished pending rows to incoming transactions that
 * aren't stored yet. Strongest pairs win first; a pending row whose two best
 * candidates score the same, or a candidate two pending rows tie for, is left
 * unmatched rather than guessed. An exact amount with no description overlap
 * pairs only when it's the only candidate on either side. Ties between
 * indistinguishable rows (same amount, date and description) pair in order,
 * since either pairing is right. exactOnly refuses any change in amount.
 * Returns pending row id -> incoming simplefinId.
 */
export function matchPendingRows(
  pending: StoredPending[],
  incoming: IncomingCandidate[],
  { exactOnly = false }: { exactOnly?: boolean } = {}
): Map<number, string> {
  const look = (r: { amount: number; date: number; description: string }): string =>
    `${r.amount}|${r.date}|${r.description}`
  const pendingLook = new Map(pending.map((p) => [p.id, look(p)]))
  const incomingLook = new Map(incoming.map((c) => [c.simplefinId, look(c)]))
  type Edge = { p: number; c: string; score: number; similar: boolean }
  const edges: Edge[] = []
  const byPending = new Map<number, Edge[]>()
  const byCandidate = new Map<string, Edge[]>()
  for (const p of pending) {
    for (const c of incoming) {
      const s = score(p, c, exactOnly)
      if (s === null) continue
      const edge = { p: p.id, c: c.simplefinId, ...s }
      edges.push(edge)
      push(byPending, p.id, edge)
      push(byCandidate, c.simplefinId, edge)
    }
  }
  const viable = new Set(
    edges.filter(
      (e) => e.similar || (byPending.get(e.p)!.length === 1 && byCandidate.get(e.c)!.length === 1)
    )
  )

  const matches = new Map<number, string>()
  const taken = new Set<string>()
  // a rival still in play with the same score makes the pair a coin flip,
  // unless the rival is a twin of this pair's own row
  const twin = (o: Edge, e: Edge): boolean =>
    o.p === e.p
      ? incomingLook.get(o.c) === incomingLook.get(e.c)
      : pendingLook.get(o.p) === pendingLook.get(e.p)
  const tied = (list: Edge[], e: Edge): boolean =>
    list.some(
      (o) =>
        o !== e &&
        o.score === e.score &&
        viable.has(o) &&
        !matches.has(o.p) &&
        !taken.has(o.c) &&
        !twin(o, e)
    )
  for (const e of [...viable].sort((a, b) => b.score - a.score)) {
    if (matches.has(e.p) || taken.has(e.c)) continue
    if (tied(byPending.get(e.p)!, e) || tied(byCandidate.get(e.c)!, e)) continue
    matches.set(e.p, e.c)
    taken.add(e.c)
  }
  return matches
}
