import type { EnvelopeSummary } from '@shared/budgets'
import type { OnBudgetDrill } from '@/components/reports/use-drill'
import { EnvelopeActionsMenu, EnvelopeFill } from '@/components/budget/envelope-fields'
import { Amount } from '@/components/amount'
import { BalanceBadge, EnvelopeMeter, EnvelopeName } from '@/components/budget/envelope-progress'
import { Card, CardContent } from '@/components/ui/card'

/** One envelope: title and balance, the bar, then the fill and spent line. Its
 * actions menu opens the Edit dialog. */
export function EnvelopeCard({
  envelope,
  month,
  currency,
  pace,
  budgetedIds,
  onDrill
}: {
  envelope: EnvelopeSummary
  month: string
  currency: string
  pace: number | null
  budgetedIds: number[]
  onDrill?: OnBudgetDrill
}) {
  return (
    <Card className="gap-0 py-4">
      <CardContent className="space-y-3 px-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <EnvelopeName
              name={envelope.categoryName}
              onDrill={onDrill && (() => onDrill([envelope.categoryId]))}
              className="text-base font-semibold tracking-tight"
            />
            <BalanceBadge balance={envelope.balance} currency={currency} />
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <EnvelopeActionsMenu envelope={envelope} month={month} budgetedIds={budgetedIds} />
          </div>
        </div>

        <EnvelopeMeter spent={envelope.spent} fill={envelope.fill} pace={pace} />

        <div className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground">
          <p className="min-w-0">
            <SpendStatus envelope={envelope} currency={currency} />{' '}
            <EnvelopeFill envelope={envelope} currency={currency} />
          </p>
          {/* a zero fill's status line already leads with the spent amount */}
          {envelope.fill > 0 && (
            <p className="flex shrink-0 items-baseline gap-1.5">
              Spent
              <span className="font-medium text-foreground tabular-nums">
                <Amount value={envelope.spent} currency={currency} colored={false} tween />
              </span>
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

function SpendStatus({ envelope, currency }: { envelope: EnvelopeSummary; currency: string }) {
  const { spent, fill } = envelope
  if (fill === 0)
    return (
      <span>
        <Amount value={spent} currency={currency} colored={false} /> spent of
      </span>
    )
  if (spent > fill)
    return (
      <span>
        <span className="font-medium text-destructive">
          <Amount value={spent - fill} currency={currency} colored={false} tween /> over
        </span>{' '}
        a fill of
      </span>
    )
  return (
    <span>
      <span className="font-medium text-foreground">
        <Amount value={fill - spent} currency={currency} colored={false} tween />
      </span>{' '}
      left of
    </span>
  )
}
