import fs from 'node:fs'
import { app, dialog, ipcMain } from 'electron'
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  like,
  lte,
  or,
  sql,
  sum,
  type SQL
} from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { db } from '../db'
import { createLogger } from '../logging'
import { canEncryptAccessUrl, decryptAccessUrl, encryptAccessUrl } from '../access-url'
import {
  connections,
  accounts,
  actionLog,
  actionLogTransactions,
  categories,
  deletedSyncAccounts,
  holdings,
  transactions
} from '../db/schema'
import type { ConnectionRow } from '../db/schema'
import { readSettings } from '../settings-store'
import {
  claimAccessUrl,
  fetchAccounts,
  parseAmount,
  SfinErrlistError,
  type SfinAccountSet
} from '../simplefin'
import { IMPORT_ID_PREFIX, matchImportedRows } from '../import/dedupe'
import { matchPendingRows, PENDING_SETTLE_WINDOW_SECONDS } from '../pending-match'
import { balanceDeltaWhere, withDerivedBalance } from '../accounts/balance'
import { transactionDate } from '../db/expressions'
import {
  filteredWhere,
  transactionRows,
  transactionsPage,
  transactionSums
} from './transactions-page'
import { transactionsCsv } from '../export'
import { inRun, newRun, recordAction } from './action-log'
import { applyRulesInTx, chunked } from './rules'
import { pruneOrphanedSuggestions } from './rule-suggestions'
import { detectTransferPairs, TRANSFER_WINDOW_SECONDS, type TransferCandidate } from '../transfers'
import {
  IPC,
  connectInputSchema,
  accountIdSchema,
  accountRenameSchema,
  type Connection,
  type SyncResult
} from '@shared/ipc'
import {
  filteredAccountTransactionsQuerySchema,
  filteredTransactionsQuerySchema,
  transactionSumsQuerySchema,
  transactionsExportQuerySchema
} from '@shared/transaction-filters'
import { buildWhere } from '../reports/filters'

const FIRST_SYNC_WINDOW_SECONDS = 90 * 24 * 60 * 60
const RESYNC_OVERLAP_SECONDS = 7 * 24 * 60 * 60

const log = createLogger('sync')

export function detectTransfersEnabled(): boolean {
  return readSettings().detectTransfers
}

export function applyRulesOnSyncEnabled(): boolean {
  return readSettings().applyRulesOnSync
}

// the bridge's own site, where the user re-authorizes banks; the origin alone
// carries none of the access URL's embedded credentials
function bridgeUrl(row: ConnectionRow): string | null {
  try {
    const { origin } = new URL(decryptAccessUrl(row.accessUrlEncrypted))
    // non-http schemes (the demo bridge) have no origin to link to
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

function toConnection(row: ConnectionRow): Connection {
  // accessUrlEncrypted deliberately never crosses IPC
  return {
    lastSyncedAt: row.lastSyncedAt,
    createdAt: row.createdAt,
    lastSyncErrors: row.lastSyncErrors ?? [],
    lastSyncFailedAt: row.lastSyncFailedAt,
    lastSyncFailure: row.lastSyncFailure,
    bridgeUrl: bridgeUrl(row)
  }
}

// the app supports a single SimpleFIN connection; oldest row wins if legacy data has more
function connectionRow(): ConnectionRow | undefined {
  return db.select().from(connections).orderBy(asc(connections.id)).limit(1).get()
}

// the drizzle transaction handle passed to db.transaction() callbacks
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

// detect transfers (cheap: bucketed by amount) and file them under the
// Transfers system category. Only uncategorized rows are candidates to flip
// — a category the user set is never overwritten — but legs already in
// Transfers still join the candidate pool, so a leg the user marked by hand
// in an earlier sync completes when its partner shows up now. One 'detector'
// entry is logged to undo from. Shared by sync and file import; callers gate
// on detectTransfersEnabled(). Returns the number of pairs detected.
// With a scope, only pairs with at least one leg among those rows are marked.
export function detectAndMarkTransfersInTx(tx: Tx, scope?: { transactionIds: number[] }): number {
  const transfersCategoryId = tx
    .select({ id: categories.id })
    .from(categories)
    .where(eq(categories.systemKey, 'transfers'))
    .get()?.id
  if (transfersCategoryId === undefined) return 0

  if (scope) {
    const scoped = scopedCandidates(tx, transfersCategoryId, scope.transactionIds)
    return markTransferPairs(tx, transfersCategoryId, scoped)
  }

  const candidateColumns = {
    id: transactions.id,
    accountId: transactions.accountId,
    amount: transactions.amount,
    date: transactionDate,
    // currency gates pairing so equal integer magnitudes in different currencies
    // (e.g. -$100.00 vs +€100.00) are never mistaken for a transfer
    currency: accounts.currency
  }
  const unmarked = tx
    .select(candidateColumns)
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(
      and(
        eq(transactions.pending, false),
        isNull(transactions.deletedAt),
        isNull(transactions.categoryId)
      )
    )
    .all()
  if (unmarked.length === 0) return 0

  // a marked leg can only pair with an unmarked one within the window, so
  // only pull marked rows near the unmarked date range — keeps this bounded
  // as transfer history accumulates rather than re-scanning every past leg
  let minDate = Infinity
  let maxDate = -Infinity
  for (const r of unmarked) {
    if (r.date < minDate) minDate = r.date
    if (r.date > maxDate) maxDate = r.date
  }
  const marked = tx
    .select(candidateColumns)
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(
      and(
        eq(transactions.pending, false),
        isNull(transactions.deletedAt),
        eq(transactions.categoryId, transfersCategoryId),
        gte(transactionDate, minDate - TRANSFER_WINDOW_SECONDS),
        lte(transactionDate, maxDate + TRANSFER_WINDOW_SECONDS)
      )
    )
    .all()

  const candidates = [
    ...unmarked.map((r) => ({ ...r, isTransfer: false })),
    ...marked.map((r) => ({ ...r, isTransfer: true }))
  ]
  return markTransferPairs(tx, transfersCategoryId, { candidates })
}

// The pool a scoped run needs to decide every pair touching `ids` as a full
// run would: a row's partner lies within one window of it, and that partner's
// other candidates (which the 1:1 exclusivity check counts) within one more, so
// take two windows of same-magnitude rows on either side.
function scopedCandidates(
  tx: Tx,
  transfersCategoryId: number,
  ids: number[]
): { candidates: TransferCandidate[]; focus: Set<number> } {
  const transferCandidateColumns = {
    id: transactions.id,
    accountId: transactions.accountId,
    amount: transactions.amount,
    date: transactionDate,
    currency: accounts.currency,
    categoryId: transactions.categoryId
  }
  const eligible = and(
    eq(transactions.pending, false),
    isNull(transactions.deletedAt),
    or(isNull(transactions.categoryId), eq(transactions.categoryId, transfersCategoryId))
  )
  const fresh = chunked(ids).flatMap((part) =>
    tx
      .select(transferCandidateColumns)
      .from(transactions)
      .innerJoin(accounts, eq(transactions.accountId, accounts.id))
      .where(and(eligible, inArray(transactions.id, part)))
      .all()
  )
  const focus = new Set(fresh.map((r) => r.id))
  if (fresh.length === 0) return { candidates: [], focus }

  const magnitudes = new Set(fresh.map((r) => Math.abs(r.amount)))
  let minDate = Infinity
  let maxDate = -Infinity
  for (const r of fresh) {
    if (r.date < minDate) minDate = r.date
    if (r.date > maxDate) maxDate = r.date
  }
  const reach = 2 * TRANSFER_WINDOW_SECONDS
  const candidates = tx
    .select(transferCandidateColumns)
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(
      and(eligible, gte(transactionDate, minDate - reach), lte(transactionDate, maxDate + reach))
    )
    .all()
    .filter((r) => magnitudes.has(Math.abs(r.amount)))
    .map(({ categoryId, ...r }) => ({ ...r, isTransfer: categoryId === transfersCategoryId }))
  return { candidates, focus }
}

function markTransferPairs(
  tx: Tx,
  transfersCategoryId: number,
  { candidates, focus }: { candidates: TransferCandidate[]; focus?: Set<number> }
): number {
  let pairs = detectTransferPairs(candidates)
  if (focus) pairs = pairs.filter((p) => p.ids.some((id) => focus.has(id)))
  const ids = pairs.flatMap((p) => p.toMark)
  if (ids.length === 0) return 0

  for (const part of chunked(ids)) {
    tx.update(transactions)
      .set({ categoryId: transfersCategoryId })
      .where(inArray(transactions.id, part))
      .run()
  }
  const partnerOf = new Map<number, number>()
  for (const {
    ids: [a, b]
  } of pairs) {
    partnerOf.set(a, b)
    partnerOf.set(b, a)
  }
  for (const [id, partner] of partnerOf) {
    tx.update(transactions).set({ transferPairId: partner }).where(eq(transactions.id, id)).run()
  }
  recordAction(tx, {
    source: 'detector',
    label: `Detected ${pairs.length} transfer${pairs.length === 1 ? '' : 's'}`,
    changes: ids.map((id) => ({
      transactionId: id,
      field: 'categoryId',
      before: null,
      after: transfersCategoryId,
      transferPairId: partnerOf.get(id)
    }))
  })
  return pairs.length
}

/**
 * Which of this account's incoming transactions the user already imported by
 * hand, mapped to the transaction holding it. Unconditional: an unrecognised
 * duplicate of something you already have isn't a preference, it's a bug.
 * See matchImportedRows for the pairing rule; everything account-shaped lives here.
 */
function claimImportedRows(
  tx: Tx,
  accountId: number,
  incoming: SfinAccountSet['accounts'][number]['transactions']
): Map<string, number> {
  const candidates = tx
    .select({ id: transactions.id, posted: transactions.posted, amount: transactions.amount })
    .from(transactions)
    .where(
      and(
        eq(transactions.accountId, accountId),
        // a soft-deleted import is an undone import or a row the user deleted;
        // reviving it as a synced transaction would undo that, so let the bank's
        // copy insert fresh instead (same call annotateDuplicates makes)
        isNull(transactions.deletedAt),
        like(transactions.simplefinId, `${IMPORT_ID_PREFIX}%`)
      )
    )
    .all()
  if (candidates.length === 0) return new Map()

  // every id already on this account, soft-deleted rows included: the unique
  // index spans them, so a transaction we've stored before must upsert onto its
  // own row rather than rewrite an imported one into a collision
  const stored = new Set(
    tx
      .select({ simplefinId: transactions.simplefinId })
      .from(transactions)
      .where(eq(transactions.accountId, accountId))
      .all()
      .map((r) => r.simplefinId)
  )

  return matchImportedRows(
    incoming
      // a pending charge's amount and date can still change; let it post first,
      // and settlePendingRows retires the pending twin
      .filter((t) => !(t.pending ?? false) && !stored.has(t.id))
      .map((t) => ({ simplefinId: t.id, posted: t.posted, amount: parseAmount(t.amount) })),
    candidates
  )
}

/**
 * Reconciles this account's stored pending rows with the incoming payload.
 * A row whose id is still reported upserts in place as usual. One the bank
 * stopped reporting is paired by content (matchPendingRows) with an incoming
 * transaction we have never stored: the caller rewrites the pending row with
 * that transaction's bank fields, so it keeps its id and with it the category,
 * soft delete, transfer pair and action-log history, and no user-owned column
 * is written. A soft-deleted one adopts only an exact-amount twin, so a
 * delete sticks to the same charge but a released hold doesn't hide a
 * different final amount. Unpaired ones were dropped by the bank and are
 * deleted, except one the user categorized by hand that is still inside the
 * settle window and has no posted twin stored already: banks often drop the
 * pending entry a sync before the posted one shows up, so it waits for a later
 * sync rather than losing the user's choice.
 * Returns incoming simplefinId -> adopted pending row id.
 */
function settlePendingRows(
  tx: Tx,
  accountId: number,
  incoming: SfinAccountSet['accounts'][number]['transactions'],
  now: number
): Map<string, number> {
  const reported = new Set(incoming.map((t) => t.id))
  const vanished = tx
    .select({
      id: transactions.id,
      simplefinId: transactions.simplefinId,
      amount: transactions.amount,
      description: transactions.description,
      date: transactionDate,
      categoryId: transactions.categoryId,
      deletedAt: transactions.deletedAt
    })
    .from(transactions)
    .where(and(eq(transactions.accountId, accountId), eq(transactions.pending, true)))
    .all()
    .filter((r) => !reported.has(r.simplefinId))
  if (vanished.length === 0) return new Map()

  const stored = new Set(
    tx
      .select({ simplefinId: transactions.simplefinId })
      .from(transactions)
      .where(eq(transactions.accountId, accountId))
      .all()
      .map((r) => r.simplefinId)
  )
  const fresh = incoming
    .filter((t) => !stored.has(t.id))
    .map((t) => ({
      simplefinId: t.id,
      amount: parseAmount(t.amount),
      description: t.description,
      date: t.posted || t.transacted_at || 0
    }))
  const matches = matchPendingRows(
    vanished.filter((r) => r.deletedAt === null),
    fresh
  )
  const taken = new Set(matches.values())
  for (const [rowId, simplefinId] of matchPendingRows(
    vanished.filter((r) => r.deletedAt !== null),
    fresh.filter((c) => !taken.has(c.simplefinId)),
    { exactOnly: true }
  )) {
    matches.set(rowId, simplefinId)
  }

  const handPicked = userCategorized(
    tx,
    vanished
      .filter(
        (r) =>
          !matches.has(r.id) &&
          r.deletedAt === null &&
          r.categoryId !== null &&
          r.date > 0 &&
          now - r.date <= PENDING_SETTLE_WINDOW_SECONDS
      )
      .map((r) => r.id)
  )
  // a twin the bank reported while this row was still pending is stored
  // already, so there is nothing left to wait for
  const postedTwins = matchPendingRows(
    vanished.filter((r) => handPicked.has(r.id)),
    tx
      .select({
        simplefinId: transactions.simplefinId,
        amount: transactions.amount,
        description: transactions.description,
        date: transactionDate
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.accountId, accountId),
          eq(transactions.pending, false),
          gte(transactionDate, now - 2 * PENDING_SETTLE_WINDOW_SECONDS)
        )
      )
      .all()
  )
  const waiting = (id: number): boolean => handPicked.has(id) && !postedTwins.has(id)
  const dropped = vanished.filter((r) => !matches.has(r.id) && !waiting(r.id)).map((r) => r.id)
  for (const part of chunked(dropped)) {
    tx.delete(transactions).where(inArray(transactions.id, part)).run()
  }
  return new Map([...matches].map(([rowId, simplefinId]) => [simplefinId, rowId]))
}

// rows among ids whose live category came from a manual edit
function userCategorized(tx: Tx, ids: number[]): Set<number> {
  if (ids.length === 0) return new Set()
  return new Set(
    chunked(ids).flatMap((part) =>
      tx
        .selectDistinct({ id: actionLogTransactions.transactionId })
        .from(actionLogTransactions)
        .innerJoin(actionLog, eq(actionLog.id, actionLogTransactions.entryId))
        .where(
          and(
            inArray(actionLogTransactions.transactionId, part),
            eq(actionLog.source, 'user'),
            isNull(actionLog.undoneAt)
          )
        )
        .all()
        .map((r) => r.id)
    )
  )
}

// A disconnect detaches synced accounts (connectionId -> null) rather than
// deleting them. When the bank reports one of them again, hand it back to the
// connection so the upsert below lands on it instead of creating a duplicate;
// its transactions keep their bank ids, so they upsert in place too.
function adoptDetachedAccount(tx: Tx, connectionId: number, simplefinId: string): void {
  const attached = tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.connectionId, connectionId), eq(accounts.simplefinId, simplefinId)))
    .get()
  if (attached) return
  const detached = tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(isNull(accounts.connectionId), eq(accounts.simplefinId, simplefinId)))
    .orderBy(asc(accounts.id))
    .get()
  if (!detached) return
  tx.update(accounts).set({ connectionId }).where(eq(accounts.id, detached.id)).run()
}

export async function syncConnection(): Promise<SyncResult> {
  const row = connectionRow()
  if (!row) throw new Error('Not connected to SimpleFIN')

  const accessUrl = decryptAccessUrl(row.accessUrlEncrypted)
  const now = Math.floor(Date.now() / 1000)
  const startDate = row.lastSyncedAt
    ? row.lastSyncedAt - RESYNC_OVERLAP_SECONDS
    : now - FIRST_SYNC_WINDOW_SECONDS

  const payload = await fetchAccounts(accessUrl, startDate)
  const institutionByConnId = new Map(payload.connections.map((c) => [c.conn_id, c.name]))

  const detectEnabled = detectTransfersEnabled()
  const rulesEnabled = applyRulesOnSyncEnabled()

  const result = inRun(newRun('sync', 'Sync with SimpleFIN'), () =>
    db.transaction((tx) => {
      let matchedImports = 0
      // prepared once for every account's rows. The conflict `set` reads back
      // the row being inserted (excluded.*), so it writes exactly txnValues
      const excluded = (column: SQLiteColumn): SQL => sql.raw(`excluded."${column.name}"`)
      const upsertTxn = tx
        .insert(transactions)
        .values({
          accountId: sql.placeholder('accountId'),
          simplefinId: sql.placeholder('simplefinId'),
          posted: sql.placeholder('posted'),
          amount: sql.placeholder('amount'),
          description: sql.placeholder('description'),
          pending: sql.placeholder('pending'),
          transactedAt: sql.placeholder('transactedAt')
        })
        .onConflictDoUpdate({
          target: [transactions.accountId, transactions.simplefinId],
          set: {
            accountId: excluded(transactions.accountId),
            simplefinId: excluded(transactions.simplefinId),
            posted: excluded(transactions.posted),
            amount: excluded(transactions.amount),
            description: excluded(transactions.description),
            pending: excluded(transactions.pending),
            transactedAt: excluded(transactions.transactedAt)
          }
        })
        .prepare()

      const deleted = new Set(
        tx
          .select()
          .from(deletedSyncAccounts)
          .all()
          .map((r) => r.simplefinId)
      )
      for (const account of payload.accounts) {
        if (deleted.has(account.id)) continue
        adoptDetachedAccount(tx, row.id, account.id)
        const identity = {
          connectionId: row.id,
          simplefinId: account.id,
          institutionName: account.conn_id
            ? (institutionByConnId.get(account.conn_id) ?? null)
            : null,
          currency: account.currency
        }
        // A bridge that reports no balance leaves the anchor alone rather than
        // zeroing it, so an existing account keeps the last real figure and only
        // its delta moves. A brand-new one starts at 0 anchored at the epoch,
        // where the derived balance is just the sum of everything we hold — the
        // best available guess — and self-corrects on the first sync that does
        // report a balance.
        const anchor =
          account.balance === undefined
            ? null
            : {
                balance: parseAmount(account.balance),
                availableBalance: account['available-balance']
                  ? parseAmount(account['available-balance'])
                  : null,
                balanceDate: account['balance-date'] ?? now
              }
        if (!anchor) log.warn('accounts.noBalance', { simplefinId: account.id })
        const [accountRow] = tx
          .insert(accounts)
          .values({
            ...identity,
            name: account.name,
            ...(anchor ?? { balance: 0, balanceDate: 0 })
          })
          .onConflictDoUpdate({
            target: [accounts.connectionId, accounts.simplefinId],
            // omitting the balance columns is what preserves the existing anchor;
            // omitting name keeps a rename the user made
            set: { ...identity, ...anchor }
          })
          .returning()
          .all()

        // Adopt rows the user imported by hand before the bank reported them.
        // Imported ids are namespaced, so the upsert below can't recognise those
        // rows and would leave a second copy of every one.
        const claims = claimImportedRows(tx, accountRow.id, account.transactions)
        matchedImports += claims.size

        // a pending row the bank stopped reporting either became one of this
        // payload's new transactions (adopted in place, keeping the user's work)
        // or was dropped by the bank. Runs after the import claims so a charge
        // that settles onto an imported row doesn't also settle onto its pending
        // twin and leave two copies; that twin is dropped instead.
        const adoptions = settlePendingRows(
          tx,
          accountRow.id,
          account.transactions.filter((t) => !claims.has(t.id)),
          now
        )

        for (const txn of account.transactions) {
          // txnValues must never include categoryId or deletedAt: the upsert below
          // reuses it as the conflict `set`, and user edits/deletes live in those
          // columns — including them would wipe the edits on every sync
          const txnValues = {
            accountId: accountRow.id,
            simplefinId: txn.id,
            posted: txn.posted,
            amount: parseAmount(txn.amount),
            description: txn.description,
            pending: txn.pending ?? false,
            transactedAt: txn.transacted_at ?? null
          }
          // a claimed row becomes this transaction in place, by id: it keeps the
          // category, the edits and the action-log history already pointing at it,
          // and takes the bank's id so every later sync updates it through the
          // ordinary upsert. txnValues writes no user-owned column, as above.
          const claimed = claims.get(txn.id) ?? adoptions.get(txn.id)
          if (claimed !== undefined) {
            tx.update(transactions).set(txnValues).where(eq(transactions.id, claimed)).run()
            continue
          }

          upsertTxn.run(txnValues)
        }

        // holdings carry no user-owned columns, so replace the whole set per account:
        // this also drops positions the account no longer reports (e.g. sold)
        tx.delete(holdings).where(eq(holdings.accountId, accountRow.id)).run()
        for (const holding of account.holdings) {
          tx.insert(holdings)
            .values({
              accountId: accountRow.id,
              simplefinId: holding.id,
              symbol: holding.symbol,
              description: holding.description,
              currency: holding.currency,
              shares: holding.shares,
              marketValue: parseAmount(holding.market_value),
              costBasis: parseAmount(holding.cost_basis),
              purchasePrice: parseAmount(holding.purchase_price),
              createdAt: holding.created
            })
            // a bridge that repeats a position id keeps the first rather than failing the sync
            .onConflictDoNothing()
            .run()
        }
      }

      const detectedTransfers = detectEnabled ? detectAndMarkTransfersInTx(tx) : 0

      // apply user rules over what's left. The detector runs first (structural,
      // high-confidence pairs); rules fill the remaining untouched rows. Like the
      // detector, each firing rule logs its own action_log entry, so it's undoable.
      let rulesApplied = 0
      if (rulesEnabled) {
        // pending rows wait: a transfer leg filed by a rule now would keep that
        // category when it settles, and the detector only pairs uncategorized legs
        rulesApplied = applyRulesInTx(tx, { settledOnly: true }).categorized
      }

      // persist this sync's errlist so the connection card can surface it; a clean
      // sync writes null, clearing warnings once the underlying issue is resolved
      const lastSyncErrors =
        payload.errlist.length > 0
          ? payload.errlist.map((e) => ({ code: e.code, msg: e.msg }))
          : null
      const [updated] = tx
        .update(connections)
        .set({ lastSyncedAt: now, lastSyncErrors, lastSyncFailedAt: null, lastSyncFailure: null })
        .where(eq(connections.id, row.id))
        .returning()
        .all()
      return { updated, detectedTransfers, rulesApplied, matchedImports }
    })
  )

  // counts and codes only; the payload itself never gets logged
  log.info('sync.complete', {
    accounts: payload.accounts.length,
    transactions: payload.accounts.reduce((n, a) => n + a.transactions.length, 0),
    detectedTransfers: result.detectedTransfers,
    rulesApplied: result.rulesApplied,
    matchedImports: result.matchedImports,
    errlist: payload.errlist.length
  })

  return {
    ...toConnection(result.updated),
    detectedTransfers: result.detectedTransfers,
    rulesApplied: result.rulesApplied,
    matchedImports: result.matchedImports
  }
}

export function registerConnectionsIpc(): void {
  ipcMain.handle(IPC.connectionGet, () => {
    const row = connectionRow()
    return row ? toConnection(row) : null
  })

  ipcMain.handle(IPC.connectionConnect, async (_event, input: unknown) => {
    const { setupToken } = connectInputSchema.parse(input)
    if (!canEncryptAccessUrl()) {
      throw new Error('Credential encryption is not available on this system')
    }
    if (connectionRow()) {
      throw new Error('Already connected to SimpleFIN. Disconnect first to use a new setup token.')
    }
    // Claim + store only; sync is a separate call so a failed sync never burns
    // the single-use setup token.
    const accessUrl = await claimAccessUrl(setupToken)
    if (connectionRow()) {
      throw new Error('Already connected to SimpleFIN. Disconnect first to use a new setup token.')
    }
    const accessUrlEncrypted = encryptAccessUrl(accessUrl)
    const [row] = db.insert(connections).values({ accessUrlEncrypted }).returning().all()
    return toConnection(row)
  })

  ipcMain.handle(IPC.connectionSync, async () => {
    try {
      return await syncConnection()
    } catch (e) {
      // errlist messages can name the user's institutions; log codes instead
      if (e instanceof SfinErrlistError) {
        log.error('sync.failed', undefined, { codes: e.codes.join(',') })
      } else {
        log.error('sync.failed', e)
      }
      // kept so the failure outlives this session; the next good sync clears it
      const row = connectionRow()
      if (row) {
        db.update(connections)
          .set({
            lastSyncFailedAt: Math.floor(Date.now() / 1000),
            lastSyncFailure: e instanceof Error ? e.message : String(e),
            // a fatal errlist (e.g. a revoked bank login) is what the attention notice reads
            ...(e instanceof SfinErrlistError && { lastSyncErrors: e.errlist })
          })
          .where(eq(connections.id, row.id))
          .run()
      }
      throw e
    }
  })

  ipcMain.handle(IPC.connectionDisconnect, () => {
    // Only the credentials go. Synced accounts are detached first (the FK would
    // otherwise cascade-delete them), keeping every transaction, category and
    // edit as a manual account; reconnecting re-adopts them by SimpleFIN id.
    db.transaction((tx) => {
      tx.update(accounts)
        .set({ connectionId: null })
        .where(sql`${accounts.connectionId} IS NOT NULL`)
        .run()
      tx.delete(connections).run()
    })
    return true
  })

  /** accountId -> summed delta in milliunits; absent means 0 */
  function balanceDeltas(ids?: number[]): Map<number, number> {
    const rows = db
      .select({ accountId: transactions.accountId, delta: sum(transactions.amount) })
      .from(transactions)
      .innerJoin(accounts, eq(accounts.id, transactions.accountId))
      .where(balanceDeltaWhere(ids))
      .groupBy(transactions.accountId)
      .all()
    // drizzle types SQLite's sum() as string | null
    return new Map(rows.map((r) => [r.accountId, Number(r.delta ?? 0)]))
  }

  ipcMain.handle(IPC.accountsList, () => {
    const counts = new Map(
      db
        .select({ accountId: holdings.accountId, n: count() })
        .from(holdings)
        .groupBy(holdings.accountId)
        .all()
        .map((r) => [r.accountId, r.n])
    )
    const deltas = balanceDeltas()
    return db
      .select()
      .from(accounts)
      .orderBy(asc(accounts.institutionName), asc(accounts.name))
      .all()
      .map((a) =>
        withDerivedBalance({ ...a, holdingsCount: counts.get(a.id) ?? 0 }, deltas.get(a.id) ?? 0)
      )
  })

  ipcMain.handle(IPC.accountsGet, (_event, input: unknown) => {
    const id = accountIdSchema.parse(input)
    const row = db.select().from(accounts).where(eq(accounts.id, id)).get()
    if (!row) return null
    const c = db.select({ n: count() }).from(holdings).where(eq(holdings.accountId, id)).get()
    return withDerivedBalance(
      { ...row, holdingsCount: c?.n ?? 0 },
      balanceDeltas([id]).get(id) ?? 0
    )
  })

  ipcMain.handle(IPC.accountsRename, (_event, input: unknown) => {
    const { id, name } = accountRenameSchema.parse(input)
    const { changes } = db.update(accounts).set({ name }).where(eq(accounts.id, id)).run()
    if (changes === 0) throw new Error('Account not found')
    return true
  })

  ipcMain.handle(IPC.accountsDelete, (_event, input: unknown) => {
    const id = accountIdSchema.parse(input)
    const row = db.select().from(accounts).where(eq(accounts.id, id)).get()
    if (!row) throw new Error('Account not found')
    db.transaction((tx) => {
      // remember a synced account, attached or detached, so no later sync recreates it
      if (row.simplefinId !== null) {
        tx.insert(deletedSyncAccounts)
          .values({ simplefinId: row.simplefinId })
          .onConflictDoNothing()
          .run()
      }
      // cascades to transactions and holdings; action_log entries pointing at the
      // deleted transactions are safe: undo/redo's guarded writes no-op on missing rows
      tx.delete(accounts).where(eq(accounts.id, id)).run()
    })
    // a suggestion whose cluster lived
    // only on this account now backs nothing, so drop it (and its notification)
    // rather than leave a dead row hidden in the list forever
    pruneOrphanedSuggestions()
    return true
  })

  ipcMain.handle(IPC.accountHoldings, (_event, input: unknown) => {
    const id = accountIdSchema.parse(input)
    return db
      .select()
      .from(holdings)
      .where(eq(holdings.accountId, id))
      .orderBy(desc(holdings.marketValue))
      .all()
  })

  ipcMain.handle(IPC.accountTransactions, (_event, input: unknown) => {
    const q = filteredAccountTransactionsQuerySchema.parse(input)
    // the page's account scope is authoritative: accountIds from a loaded
    // saved filter are ignored (the renderer strips them too)
    const filterWhere = q.filters
      ? buildWhere(
          { ...q.filters, accountIds: undefined },
          { keepUnknownDates: true, keepOpeningBalances: true }
        )
      : undefined
    return transactionsPage(and(eq(transactions.accountId, q.accountId), filterWhere), q, [
      q.accountId
    ])
  })

  ipcMain.handle(IPC.transactionsList, (_event, input: unknown) => {
    const q = filteredTransactionsQuerySchema.parse(input)
    return transactionsPage(
      q.filters
        ? buildWhere(q.filters, { keepUnknownDates: true, keepOpeningBalances: true })
        : undefined,
      q,
      q.filters?.accountIds
    )
  })

  // the header's filtered total: same predicate as the two list handlers above,
  // so it always totals exactly the rows the table is showing
  ipcMain.handle(IPC.transactionsSums, (_event, input: unknown) => {
    const { filters, accountId } = transactionSumsQuerySchema.parse(input)
    return transactionSums(filteredWhere(filters, accountId))
  })

  ipcMain.handle(IPC.transactionsExportCsv, async (_event, input: unknown) => {
    const q = transactionsExportQuerySchema.parse(input)
    const filePath =
      !app.isPackaged && q.filePath
        ? q.filePath
        : (
            await dialog.showSaveDialog({
              defaultPath: `shmoney transactions ${new Date().toLocaleDateString('en-CA')}.csv`,
              filters: [{ name: 'CSV', extensions: ['csv'] }]
            })
          ).filePath
    if (!filePath) return null
    fs.writeFileSync(
      filePath,
      transactionsCsv(transactionRows(filteredWhere(q.filters, q.accountId), q.sortBy, q.sortDir))
    )
    return filePath
  })
}
