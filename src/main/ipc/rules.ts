import { ipcMain } from 'electron'
import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { db } from '../db'
import { accounts, categories, rules, transactions } from '../db/schema'
import { notOpeningSql, notTransferSql } from '../db/system-categories'
import type { RuleRow } from '../db/schema'
import { inRun, newRun, recordAction } from './action-log'
import { snapshotRule } from '../db/deletion-snapshots'
import { acceptCoveredSuggestions, reopenUncoveredAcceptedSuggestions } from './rule-suggestions'
import { transactionDate } from '../db/expressions'
import { compileConditions } from '../rules'
import { idSchema, type ActionChange } from '@shared/ipc'
import {
  RULES_IPC,
  ruleActionSchema,
  ruleApplyOptionsSchema,
  ruleConditionsSchema,
  ruleCreateSchema,
  ruleReorderSchema,
  ruleUpdateSchema,
  type Rule,
  type RuleAction,
  type RulePreview,
  type RulePreviewTransaction,
  type RulesApplyResult
} from '@shared/rules'

import { createLogger } from '../logging'

// the drizzle transaction handle passed to db.transaction() callbacks
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

const log = createLogger('rules')

// SQLite caps bound variables per statement at 32,766; id lists that grow with
// the user's data go through in slices well under that
const SQL_ID_CHUNK = 5000

export function chunked<T>(items: T[], size = SQL_ID_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** how many rows per rule the dry-run sends back; the rest are only counted */
const PREVIEW_ROWS_PER_RULE = 50

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

// upgrade a stored condition blob from the pre-multi-phrase shape: a description
// text condition held a single `value`; it now holds a `phrases` array. A legacy
// regex op is intentionally left un-normalized so it fails the schema and the
// rule is dropped (a regex can't be re-expressed as a literal phrase).
function normalizeConditions(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const c = raw as Record<string, unknown>
  const d = c.description
  if (d && typeof d === 'object' && 'value' in d && !('phrases' in d)) {
    const legacy = d as { op?: unknown; value?: unknown }
    if (legacy.op === 'contains' || legacy.op === 'equals') {
      return { ...c, description: { op: legacy.op, phrases: [legacy.value] } }
    }
  }
  return raw
}

// parse a stored row into a Rule; drop it (rather than crash) if its JSON no
// longer matches the schema — mirrors saved-filters' defensive listing
function toRule(row: RuleRow): Rule | null {
  const conditions = ruleConditionsSchema.safeParse(normalizeConditions(row.conditions))
  const action = ruleActionSchema.safeParse(row.action)
  if (!conditions.success || !action.success) {
    // id only: rule names are user-written and don't belong in logs
    log.warn('rule.parse-failed', { id: row.id })
    return null
  }
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    priority: row.priority,
    conditions: conditions.data,
    action: action.data
  }
}

function loadRules(tx: Tx): Rule[] {
  return tx
    .select()
    .from(rules)
    .orderBy(asc(rules.priority), asc(rules.id))
    .all()
    .flatMap((row) => {
      const rule = toRule(row)
      return rule ? [rule] : []
    })
}

// rules that are safe to run now: drops disabled rules (the user toggled them
// off) and rules whose target category was deleted (applying one would violate
// the FK and abort the whole sync)
function loadApplicableRules(tx: Tx): Rule[] {
  const all = loadRules(tx).filter((r) => r.enabled)
  const wanted = [...new Set(all.map((r) => r.action.categoryId))]
  if (wanted.length === 0) return all
  const existing = new Set(
    tx
      .select({ id: categories.id })
      .from(categories)
      .where(inArray(categories.id, wanted))
      .all()
      .map((c) => c.id)
  )
  return all.filter((r) => {
    if (existing.has(r.action.categoryId)) return true
    log.warn('rule.target-category-deleted', { id: r.id })
    return false
  })
}

// enabled, applicable rules in priority order — used by the suggestion detector
// to skip descriptions an existing rule already handles (loadApplicableRules
// already drops disabled rules)
export function loadEnabledRules(): Rule[] {
  return db.transaction((tx) => loadApplicableRules(tx))
}

/**
 * Delete rules whose target category no longer exists. action.categoryId is a
 * loose JSON reference (no FK), so removing a category orphans the rule:
 * loadApplicableRules skips it at apply time, yet the row lingers in the list
 * still showing as enabled. Called after any category removal (single delete,
 * group delete, reset-to-defaults). Only prunes rules whose categoryId is a
 * valid number pointing at a now-missing category; a rule with malformed JSON is
 * left alone (handled defensively elsewhere). Returns the number deleted.
 */
export function pruneOrphanedRules(): number {
  return db.transaction((tx) => {
    const existing = new Set(
      tx
        .select({ id: categories.id })
        .from(categories)
        .all()
        .map((c) => c.id)
    )
    const orphaned = tx
      .select({ id: rules.id, action: rules.action })
      .from(rules)
      .all()
      .filter((r) => {
        const categoryId = (r.action as { categoryId?: unknown }).categoryId
        return typeof categoryId === 'number' && !existing.has(categoryId)
      })
      .map((r) => r.id)
    if (orphaned.length === 0) return 0
    tx.delete(rules).where(inArray(rules.id, orphaned)).run()
    log.info('rules.pruned-orphaned', { count: orphaned.length })
    return orphaned.length
  })
}

// Narrows which rows a run considers: an explicit id list or a single account.
// Omitted (or empty) means every untouched row, the sync/manual-apply default.
export interface RuleApplyScope {
  transactionIds?: number[]
  accountId?: number
}

// rows a run may touch: within scope and not soft-deleted. An id scope comes
// back as one filter per slice of ids; the union of their matches is the scope.
function baseFilters(scope?: RuleApplyScope, settledOnly = false): SQL[] {
  const live = settledOnly
    ? and(isNull(transactions.deletedAt), eq(transactions.pending, false))!
    : isNull(transactions.deletedAt)
  const ids = scope?.transactionIds
  if (ids) {
    if (ids.length === 0) return [and(inArray(transactions.id, ids), live)!]
    return chunked(ids).map((part) => and(inArray(transactions.id, part), live)!)
  }
  if (scope?.accountId !== undefined)
    return [and(eq(transactions.accountId, scope.accountId), live)!]
  return [live]
}

// one rule's matches across every base filter, minus rows an earlier rule claimed
function matchRule(
  tx: Tx,
  bases: SQL[],
  rule: Rule,
  overrideCategories: boolean,
  claimed: Set<number>
): { id: number; categoryId: number | null }[] {
  const conditions = and(eligibility(overrideCategories), compileConditions(rule.conditions))
  return bases.flatMap((base) =>
    tx
      .select({ id: transactions.id, categoryId: transactions.categoryId })
      .from(transactions)
      .where(and(base, conditions))
      .all()
      .filter((r) => !claimed.has(r.id))
  )
}

// which matched rows a rule may claim: only blank categories unless overriding,
// and even an override never touches a row filed under Transfers or Starting
// balance — silently turning either into income/expense would corrupt reports.
// (the non-override branch is already safe: both carry a category)
function eligibility(overrideCategories: boolean): SQL {
  return overrideCategories
    ? and(notTransferSql(), notOpeningSql())!
    : isNull(transactions.categoryId)
}

/**
 * Run every applicable rule over the untouched rows, write the changes, and log
 * one action_log entry per rule that fired (source 'rule') so each is reviewable
 * and undoable. Shared by the sync handler and the manual "Apply rules now"
 * (both unscoped; manual apply may pass overrideCategories to overwrite an
 * existing category) and auto-categorize, which scopes the run to its selection.
 */
export function applyRulesInTx(
  tx: Tx,
  {
    overrideCategories = false,
    scope,
    settledOnly = false
  }: { overrideCategories?: boolean; scope?: RuleApplyScope; settledOnly?: boolean } = {}
): RulesApplyResult {
  const bases = baseFilters(scope, settledOnly)
  const claimed = new Set<number>()
  let categorized = 0
  let rulesFired = 0

  for (const rule of loadApplicableRules(tx)) {
    // matching runs in SQL; the first rule to claim a row owns it, so later
    // rules skip anything already claimed
    const matched = matchRule(tx, bases, rule, overrideCategories, claimed)
    if (matched.length === 0) continue
    for (const r of matched) claimed.add(r.id)

    const categoryId = rule.action.categoryId
    // under override a match can include rows already at the target; skip
    // those so we don't write or log a before===after no-op
    const changed = matched.filter((r) => (r.categoryId ?? null) !== categoryId)
    if (changed.length === 0) continue
    const ids = changed.map((r) => r.id)
    for (const part of chunked(ids)) {
      tx.update(transactions).set({ categoryId }).where(inArray(transactions.id, part)).run()
    }
    recordAction(tx, {
      source: 'rule',
      label: `Rule "${rule.name}" categorized ${plural(ids.length, 'transaction')}`,
      changes: changed.map((r): ActionChange => ({
        transactionId: r.id,
        field: 'categoryId',
        before: r.categoryId ?? null,
        after: categoryId
      }))
    })
    categorized += ids.length
    rulesFired++
  }
  return { categorized, rulesFired }
}

// dry-run: the same matching, but instead of writing, enrich the first few
// affected rows of each rule with their display context and count the rest.
// Matching still covers every row, so later rules skip exactly what apply would.
function previewRules(tx: Tx, overrideCategories = false): RulePreview {
  const bases = baseFilters() // preview always considers every untouched row
  const claimed = new Set<number>()
  // per rule, how many rows it would change (after no-op filtering) and the
  // first of them, in priority order
  const groups: {
    rule: Rule
    total: number
    rows: { id: number; categoryId: number | null }[]
  }[] = []
  for (const rule of loadApplicableRules(tx)) {
    const matched = matchRule(tx, bases, rule, overrideCategories, claimed)
    if (matched.length === 0) continue
    for (const r of matched) claimed.add(r.id)
    // drop no-op rows already at the target (only reachable under override)
    const rows = matched.filter((r) => (r.categoryId ?? null) !== rule.action.categoryId)
    if (rows.length > 0) {
      groups.push({ rule, total: rows.length, rows: rows.slice(0, PREVIEW_ROWS_PER_RULE) })
    }
  }

  const touched = [...new Set(groups.flatMap((g) => g.rows.map((r) => r.id)))]
  if (touched.length === 0) return []

  const context = new Map(
    tx
      .select({
        id: transactions.id,
        description: transactions.description,
        accountName: accounts.name,
        amount: transactions.amount,
        currency: accounts.currency,
        date: transactionDate
      })
      .from(transactions)
      .innerJoin(accounts, eq(transactions.accountId, accounts.id))
      .where(inArray(transactions.id, touched))
      .all()
      .map((r) => [r.id, r])
  )
  const categoryName = new Map(
    tx
      .select()
      .from(categories)
      .all()
      .map((c) => [c.id, c.name])
  )

  return groups.flatMap((g) => {
    const targetCategoryName = categoryName.get(g.rule.action.categoryId) ?? null
    const txns: RulePreviewTransaction[] = g.rows.flatMap((r) => {
      const c = context.get(r.id)
      if (!c) return []
      const currentCategoryName =
        r.categoryId !== null ? (categoryName.get(r.categoryId) ?? null) : null
      return [{ ...c, targetCategoryName, currentCategoryName }]
    })
    if (txns.length === 0) return []
    return [
      {
        ruleId: g.rule.id,
        ruleName: g.rule.name,
        action: g.rule.action,
        total: g.total,
        transactions: txns
      }
    ]
  })
}

// the rules table has no FK to categories, so a stale id would be stored silently
function assertActionCategory(runner: Pick<Tx, 'select'>, action: RuleAction): void {
  const found = runner
    .select({ id: categories.id })
    .from(categories)
    .where(eq(categories.id, action.categoryId))
    .get()
  if (!found) throw new Error('Category not found')
}

export function registerRulesIpc(): void {
  ipcMain.handle(RULES_IPC.list, (): Rule[] => db.transaction((tx) => loadRules(tx)))

  ipcMain.handle(RULES_IPC.create, (_event, input: unknown): Rule => {
    const { name, conditions, action } = ruleCreateSchema.parse(input)
    const now = nowSec()
    const created = db.transaction((tx) => {
      assertActionCategory(tx, action)
      const next =
        tx
          .select({ v: sql<number>`coalesce(max(${rules.priority}), -1)` })
          .from(rules)
          .get()?.v ?? -1
      const row = tx
        .insert(rules)
        .values({ name, conditions, action, priority: next + 1, createdAt: now, updatedAt: now })
        .returning()
        .get()
      const rule = toRule(row)
      if (!rule) throw new Error('Failed to create rule')
      return rule
    })
    acceptCoveredSuggestions()
    return created
  })

  ipcMain.handle(RULES_IPC.update, (_event, input: unknown): Rule => {
    const { id, name, enabled, conditions, action } = ruleUpdateSchema.parse(input)
    if (action !== undefined) assertActionCategory(db, action)
    const row = db
      .update(rules)
      .set({
        ...(name !== undefined ? { name } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(conditions !== undefined ? { conditions } : {}),
        ...(action !== undefined ? { action } : {}),
        updatedAt: nowSec()
      })
      .where(eq(rules.id, id))
      .returning()
      .get()
    if (!row) throw new Error(`Rule ${id} not found`)
    const rule = toRule(row)
    if (!rule) throw new Error(`Rule ${id} is corrupt`)
    // disabling or editing a rule can drop the coverage that suppressed an
    // accepted suggestion (a disabled rule isn't "in force"), so reconcile here
    // too, the same as the delete path does
    reopenUncoveredAcceptedSuggestions()
    acceptCoveredSuggestions()
    return rule
  })

  ipcMain.handle(RULES_IPC.delete, (_event, input: unknown): number | null => {
    const id = idSchema.parse(input)
    // hard delete, logged with the row so undo can reinsert it
    const actionId = db.transaction((tx) => {
      const snapshot = snapshotRule(tx, id)
      if (!snapshot) return null
      tx.delete(rules).where(eq(rules.id, id)).run()
      return recordAction(tx, {
        source: 'user',
        label: 'Delete rule',
        changes: [{ field: 'ruleDeleted', name: snapshot.name, snapshot }]
      })
    })
    // the deleted rule may have been the acceptance of a suggestion; with it
    // gone, that pair becomes suggestible again
    reopenUncoveredAcceptedSuggestions()
    return actionId
  })

  ipcMain.handle(RULES_IPC.reorder, (_event, input: unknown): boolean => {
    const { orderedIds } = ruleReorderSchema.parse(input)
    db.transaction((tx) => {
      // renumber every rule so none keeps a priority that collides: the listed
      // ones first, then any the (possibly stale) list left out, in their old
      // order; ids that no longer exist are ignored
      const existing = tx
        .select({ id: rules.id })
        .from(rules)
        .orderBy(asc(rules.priority), asc(rules.id))
        .all()
        .map((r) => r.id)
      const known = new Set(existing)
      const listed = new Set(orderedIds.filter((id) => known.has(id)))
      const order = [...listed, ...existing.filter((id) => !listed.has(id))]
      const now = nowSec()
      order.forEach((id, index) => {
        tx.update(rules).set({ priority: index, updatedAt: now }).where(eq(rules.id, id)).run()
      })
    })
    return true
  })

  ipcMain.handle(RULES_IPC.preview, (_event, input: unknown): RulePreview => {
    const { overrideCategories } = ruleApplyOptionsSchema.parse(input ?? {})
    return db.transaction((tx) => previewRules(tx, overrideCategories))
  })

  ipcMain.handle(RULES_IPC.apply, (_event, input: unknown): RulesApplyResult => {
    const { overrideCategories } = ruleApplyOptionsSchema.parse(input ?? {})
    return inRun(newRun('apply-rules', 'Apply rules'), () =>
      db.transaction((tx) => applyRulesInTx(tx, { overrideCategories }))
    )
  })
}
