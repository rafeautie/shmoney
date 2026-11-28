import { useState } from 'react'
import { groupEnvelopes, monthPace, type BudgetSummary } from '@shared/budgets'
import { budgetDrillFilters } from '@shared/report-drill'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { HugeiconsIcon } from '@hugeicons/react'
import { ArrowLeft01Icon, ArrowRight01Icon, PiggyBankIcon } from '@hugeicons/core-free-icons'
import { AddEnvelopeButton } from '@/components/budget/envelope-dialog'
import { PageHeader } from '@/components/page'
import { EnvelopeCard } from '@/components/budget/envelope-card'
import { EnvelopeList } from '@/components/budget/envelope-list'
import { SectionHeader } from '@/components/budget/envelope-section'
import { Amount } from '@/components/amount'
import { DrillSheetHost } from '@/components/reports/drill-sheet'
import { useOpenTransactions } from '@/components/reports/drill-context'
import { StatCards, type Stat } from '@/components/stat-cards'
import { ViewToggle } from '@/components/view-toggle'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from '@/components/ui/empty'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { useSavingsGoals, type SavingsGoals } from '@/hooks/use-savings-goals'
import { currentMonth, formatMonthLong, shiftMonth } from '@/lib/format-date'
import { useBudgetView } from '@/lib/settings'
import { TABLE_SHEET, cn } from '@/lib/utils'

export const Route = createFileRoute('/budget/')({
  component: BudgetPage
})

// planning horizon: fills inherit forward, so anything past a year out is noise
const MAX_MONTHS_AHEAD = 12

function BudgetPage() {
  return (
    <DrillSheetHost>
      <BudgetContent />
    </DrillSheetHost>
  )
}

function BudgetContent() {
  const [month, setMonth] = useState(currentMonth)
  const { budgetView, setBudgetView } = useBudgetView()

  const summaryQuery = useQuery({
    queryKey: ['budget-summary', month],
    queryFn: () => window.api.budgets.summary({ month }),
    placeholderData: (prev) => prev
  })
  const summary = summaryQuery.data
  const budgetedIds = summary?.envelopes.map((e) => e.categoryId) ?? []
  const goals = useSavingsGoals(month, summary?.currency ?? '')

  const today = currentMonth()
  const maxMonth = shiftMonth(today, MAX_MONTHS_AHEAD)
  const hasEnvelopes = summary !== undefined && summary.minMonth !== null
  const prevDisabled = !hasEnvelopes || (summary.minMonth !== null && month <= summary.minMonth)
  const nextDisabled = !hasEnvelopes || month >= maxMonth
  const pace = summary === undefined ? null : monthPace(summary.month)
  // drill the month the numbers are for, not one the picker has moved past
  const openTransactions = useOpenTransactions()
  const onDrill = (categoryIds: number[]) =>
    openTransactions(budgetDrillFilters(summary?.month ?? month, categoryIds))

  return (
    // full-height flex column so the envelope table can bleed to the app
    // edges and own its scrolling, like the transactions table
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-6 px-page pt-page-top pb-5">
        <PageHeader
          title="Budget"
          description="Envelope budgeting: fill each category monthly, and what you don't spend rolls forward."
        >
          {/* leftmost, so appearing and going does not shift the month picker */}
          {month !== today && (
            <Button variant="ghost" onClick={() => setMonth(today)}>
              Today
            </Button>
          )}
          <Button
            variant="outline"
            size="icon"
            disabled={prevDisabled}
            onClick={() => setMonth((m) => shiftMonth(m, -1))}
          >
            <HugeiconsIcon icon={ArrowLeft01Icon} className="size-4" />
            <span className="sr-only">Previous month</span>
          </Button>
          <span className="w-36 text-center text-sm font-medium">{formatMonthLong(month)}</span>
          <Button
            variant="outline"
            size="icon"
            disabled={nextDisabled}
            onClick={() => setMonth((m) => shiftMonth(m, 1))}
          >
            <HugeiconsIcon icon={ArrowRight01Icon} className="size-4" />
            <span className="sr-only">Next month</span>
          </Button>
          <ViewToggle view={budgetView} onChange={setBudgetView} />
          <AddEnvelopeButton month={month} budgetedIds={budgetedIds} />
        </PageHeader>

        {summary !== undefined && (summary.envelopes.length > 0 || goals.counted > 0) && (
          <StatCards stats={statCards(summary, goals)} currency={summary.currency} />
        )}
      </div>

      {summary === undefined ? (
        <div className="space-y-5 px-page">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : summary.envelopes.length === 0 ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-page pb-page">
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <HugeiconsIcon icon={PiggyBankIcon} />
              </EmptyMedia>
              <EmptyTitle>No Envelopes Yet</EmptyTitle>
              <EmptyDescription>
                Budget a monthly amount per category. Leftovers roll forward; overspending carries a
                negative balance.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <AddEnvelopeButton month={month} budgetedIds={budgetedIds}>
                Add Your First Envelope
              </AddEnvelopeButton>
            </EmptyContent>
          </Empty>
        </div>
      ) : budgetView === 'table' ? (
        <EnvelopeList
          summary={summary}
          pace={pace}
          onDrill={onDrill}
          className={cn('min-h-0 flex-1', TABLE_SHEET)}
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-8 px-page pb-page">
            {groupEnvelopes(summary.envelopes).map((section) => (
              <section key={section.groupId ?? 'ungrouped'} className="space-y-3">
                <SectionHeader section={section} currency={summary.currency} />
                <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
                  {section.envelopes.map((envelope) => (
                    <EnvelopeCard
                      key={envelope.categoryId}
                      envelope={envelope}
                      month={summary.month}
                      budgetedIds={budgetedIds}
                      currency={summary.currency}
                      pace={pace}
                      onDrill={onDrill}
                    />
                  ))}
                </div>
              </section>
            ))}
            {summary.unbudgetedSpent > 0 && (
              <p className="text-xs text-muted-foreground">
                Unbudgeted Spending{' '}
                <Amount
                  value={summary.unbudgetedSpent}
                  currency={summary.currency}
                  colored={false}
                />
              </p>
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  )
}

/**
 * Planned savings deliberately does not reduce `Available`, a balance rolled up
 * over every month an envelope has existed: subtracting one month's plan from
 * it would drift further from meaning anything every month. The comparison goes
 * in the Saved card's subcaption instead.
 */
function statCards(summary: BudgetSummary, goals: SavingsGoals): Stat[] {
  const stats: Stat[] = [
    { label: 'Budgeted', value: summary.totals.fill, colored: false },
    { label: 'Spent', value: summary.totals.spent, colored: false },
    // the one number where sign is the story: total rolled-forward balance
    { label: 'Available', value: summary.totals.balance, colored: true }
  ]
  // saved needs a month that has happened; only the current month shows both
  if (goals.counted > 0 && goals.showSaved) {
    stats.push({
      label: 'Saved',
      value: goals.totals.saved,
      colored: false,
      sub: goals.showPlanned ? (
        <>
          of <Amount value={goals.totals.planned} currency={summary.currency} colored={false} />{' '}
          planned
        </>
      ) : undefined
    })
  }
  return stats
}
