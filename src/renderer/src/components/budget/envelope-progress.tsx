import type { EnvelopeSummary } from '@shared/budgets'
import { Amount } from '@/components/amount'
import { PaceBar } from '@/components/pace-bar'
import { Badge } from '@/components/ui/badge'
import { DRILL_LABEL, DRILL_TARGET } from '@/components/reports/use-drill'
import { cn } from '@/lib/utils'

/** Spent against fill, with the month's elapsed share as the pace in the current month. */
export function EnvelopeMeter({
  spent,
  fill,
  pace = null
}: {
  spent: number
  fill: number
  pace?: number | null
}) {
  const pct = fill > 0 ? (spent / fill) * 100 : spent > 0 ? 100 : 0
  return (
    <PaceBar
      value={pct}
      pace={pace === null ? null : pace * 100}
      offPace="over"
      destructive={spent > fill}
      label="Spent"
    />
  )
}

/** The meter with an "X of Y" caption, for rows that have no other spend line. */
export function EnvelopeBar({
  spent,
  fill,
  currency,
  pace = null,
  className
}: {
  spent: number
  fill: number
  currency: string
  pace?: number | null
  className?: string
}) {
  return (
    <div className={cn('space-y-1.5', className)}>
      <EnvelopeMeter spent={spent} fill={fill} pace={pace} />
      <div className="text-xs text-muted-foreground">
        <Amount value={spent} currency={currency} colored={false} /> of{' '}
        <Amount value={fill} currency={currency} colored={false} />
      </div>
    </div>
  )
}

/** Envelope rollover balance; negative balances carry forward and show destructive. */
export function BalanceBadge({ balance, currency }: { balance: number; currency: string }) {
  return (
    <Badge variant={balance < 0 ? 'destructive' : 'secondary'}>
      <Amount value={balance} currency={currency} colored={false} tween />
    </Badge>
  )
}

/** Compact read-only envelope row, shared by the Budget page and the report widget. */
export function EnvelopeProgressRow({
  envelope,
  currency,
  nameClassName
}: {
  envelope: EnvelopeSummary
  currency: string
  nameClassName?: string
}) {
  return (
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className={cn('truncate text-sm', nameClassName)}>{envelope.categoryName}</span>
          {envelope.groupName && (
            <span className="truncate text-xs text-muted-foreground">{envelope.groupName}</span>
          )}
        </div>
        <EnvelopeBar spent={envelope.spent} fill={envelope.fill} currency={currency} />
      </div>
      <BalanceBadge balance={envelope.balance} currency={currency} />
    </div>
  )
}

/** A name that opens the month's spending in its envelopes; plain text when it can't. */
export function EnvelopeName({
  name,
  onDrill,
  className
}: {
  name: string
  onDrill?: () => void
  className?: string
}) {
  if (!onDrill) return <span className={cn('block truncate', className)}>{name}</span>
  return (
    <button
      type="button"
      aria-label={`${name}: show this month's transactions`}
      title="Show this month's transactions"
      onClick={onDrill}
      className={cn(
        DRILL_TARGET,
        'block max-w-full min-w-0 truncate rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring/50',
        className
      )}
    >
      <span className={DRILL_LABEL}>{name}</span>
    </button>
  )
}
