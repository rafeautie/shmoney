import type { EnvelopeSummary } from '@shared/budgets'
import type { OnBudgetDrill } from '@/components/reports/use-drill'
import { EnvelopeActionsMenu, EnvelopeFill } from '@/components/budget/envelope-fields'
import { Amount } from '@/components/amount'
import { EnvelopeMeter, EnvelopeName } from '@/components/budget/envelope-progress'
import { Card, CardContent } from '@/components/ui/card'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/** One envelope: title, the bar, then spent of the fill and what's available. Its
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
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <EnvelopeActionsMenu envelope={envelope} month={month} budgetedIds={budgetedIds} />
          </div>
        </div>

        <EnvelopeMeter spent={envelope.spent} fill={envelope.fill} pace={pace} />

        <p className="text-xs text-muted-foreground">
          <Tooltip>
            <TooltipTrigger render={<span className="cursor-default" />}>
              <span
                className={cn(
                  'font-medium tabular-nums',
                  envelope.spent > envelope.fill ? 'text-destructive' : 'text-foreground'
                )}
              >
                <Amount value={envelope.spent} currency={currency} colored={false} tween />
              </span>{' '}
              spent of <EnvelopeFill envelope={envelope} currency={currency} />
            </TooltipTrigger>
            <TooltipContent>This month&apos;s spending against the monthly fill</TooltipContent>
          </Tooltip>
          <span aria-hidden className="mx-1.5">
            ·
          </span>
          <Tooltip>
            <TooltipTrigger render={<span className="cursor-default" />}>
              <span
                className={cn(
                  'font-medium tabular-nums',
                  envelope.balance < 0 ? 'text-destructive' : 'text-foreground'
                )}
              >
                <Amount value={envelope.balance} currency={currency} colored={false} tween />
              </span>{' '}
              available
            </TooltipTrigger>
            <TooltipContent>
              <AvailableBreakdown envelope={envelope} currency={currency} />
            </TooltipContent>
          </Tooltip>
        </p>
      </CardContent>
    </Card>
  )
}

/** Available is a running total, so last month's balance falls out of this month's figures. */
function AvailableBreakdown({
  envelope,
  currency
}: {
  envelope: EnvelopeSummary
  currency: string
}) {
  const { fill, spent, balance } = envelope
  const rows: [string, string, number][] = [
    ['', 'Rolled over', balance - fill + spent],
    ['+', 'Monthly fill', fill],
    ['−', 'Spent this month', spent]
  ]
  return (
    <div className="space-y-2.5">
      <p>Includes what rolled over from previous months, not just this month&apos;s fill.</p>
      <dl className="grid grid-cols-[auto_1fr_auto] gap-x-3 gap-y-0.5 tabular-nums">
        {rows.map(([op, label, value]) => (
          <div key={label} className="contents">
            <span aria-hidden className="opacity-60">
              {op}
            </span>
            <dt>{label}</dt>
            <dd className="text-right">
              <Amount value={value} currency={currency} colored={false} />
            </dd>
          </div>
        ))}
        <div className="col-span-3 my-1 border-t border-current/20" />
        <span aria-hidden className="opacity-60">
          =
        </span>
        <dt className="font-medium">Available</dt>
        <dd className="text-right font-medium">
          <Amount value={balance} currency={currency} colored={false} />
        </dd>
      </dl>
    </div>
  )
}
