import { describe, expect, it } from 'vitest'
import {
  descriptionSimilarity,
  matchPendingRows,
  type IncomingCandidate,
  type StoredPending
} from './pending-match'

const DAY = 86_400
const T0 = 1_790_000_000

const p = (id: number, amount: number, description: string, date = T0): StoredPending => ({
  id,
  amount,
  description,
  date
})
const c = (
  simplefinId: string,
  amount: number,
  description: string,
  date = T0 + 2 * DAY
): IncomingCandidate => ({
  simplefinId,
  amount,
  description,
  date
})

describe('descriptionSimilarity', () => {
  it('ignores card noise, numbers and case', () => {
    expect(descriptionSimilarity('POS DEBIT SQ *BLUE BOTTLE 1234', 'Sq *Blue Bottle Coffee')).toBe(
      1
    )
    expect(descriptionSimilarity('AMAZON MKTPL', 'SHELL OIL 5523')).toBe(0)
  })
})

describe('matchPendingRows', () => {
  it('pairs an exact amount with a similar description', () => {
    const m = matchPendingRows([p(1, -20_000, 'BLUE BOTTLE')], [c('x', -20_000, 'BLUE BOTTLE SF')])
    expect([...m]).toEqual([[1, 'x']])
  })

  it('pairs a tip-sized change only when the description agrees', () => {
    expect(
      matchPendingRows([p(1, -40_000, 'THE DINER')], [c('x', -48_000, 'THE DINER #2')]).get(1)
    ).toBe('x')
    expect(
      matchPendingRows([p(1, -40_000, 'THE DINER')], [c('x', -48_000, 'OTHER PLACE')]).size
    ).toBe(0)
  })

  it('rejects a change beyond tolerance, a flipped sign, and a date outside the window', () => {
    expect(matchPendingRows([p(1, -40_000, 'SHELL')], [c('x', -80_000, 'SHELL')]).size).toBe(0)
    expect(matchPendingRows([p(1, -40_000, 'SHELL')], [c('x', 40_000, 'SHELL')]).size).toBe(0)
    expect(
      matchPendingRows([p(1, -40_000, 'SHELL')], [c('x', -40_000, 'SHELL', T0 + 20 * DAY)]).size
    ).toBe(0)
    expect(
      matchPendingRows([p(1, -40_000, 'SHELL')], [c('x', -40_000, 'SHELL', T0 - 3 * DAY)]).size
    ).toBe(0)
  })

  it('pairs an exact amount with a rewritten description only as the sole candidate', () => {
    expect(
      matchPendingRows([p(1, -9_990, 'PENDING AUTH')], [c('x', -9_990, 'NETFLIX.COM')]).get(1)
    ).toBe('x')
    expect(
      matchPendingRows(
        [p(1, -9_990, 'PENDING AUTH')],
        [c('x', -9_990, 'NETFLIX.COM'), c('y', -9_990, 'SPOTIFY')]
      ).size
    ).toBe(0)
  })

  it('leaves a tie unmatched instead of guessing', () => {
    const m = matchPendingRows(
      [p(1, -5_000, 'COFFEE'), p(2, -5_000, 'COFFEE SHOP')],
      [c('x', -5_000, 'COFFEE')]
    )
    expect(m.size).toBe(0)
  })

  it('pairs indistinguishable twins in order rather than calling it a tie', () => {
    const m = matchPendingRows(
      [p(1, -5_000, 'COFFEE'), p(2, -5_000, 'COFFEE')],
      [c('x', -5_000, 'COFFEE'), c('y', -5_000, 'COFFEE')]
    )
    expect(m.size).toBe(2)
    expect(new Set(m.values())).toEqual(new Set(['x', 'y']))
  })

  it('matches words in any script', () => {
    expect(descriptionSimilarity('CAFÉ ROMA', 'Café Roma 22')).toBe(1)
    expect(
      matchPendingRows(
        [p(1, -1_000_000, '東京カフェ')],
        [c('x', -1_150_000, '東京カフェ 渋谷')]
      ).get(1)
    ).toBe('x')
  })

  it('with exactOnly refuses any change in amount', () => {
    expect(
      matchPendingRows([p(1, -40_000, 'DINER')], [c('x', -48_000, 'DINER')], { exactOnly: true })
        .size
    ).toBe(0)
  })

  it('pairs two identical charges one to one', () => {
    const m = matchPendingRows(
      [p(1, -5_000, 'COFFEE', T0), p(2, -5_000, 'COFFEE', T0 + DAY)],
      [c('x', -5_000, 'COFFEE', T0 + DAY), c('y', -5_000, 'COFFEE', T0 + 2 * DAY)]
    )
    // the later charge is the nearer pairing for the later hold, which goes first
    expect([...m].sort()).toEqual([
      [1, 'y'],
      [2, 'x']
    ])
  })

  it('never pairs a zero amount', () => {
    expect(matchPendingRows([p(1, 0, 'VERIFY')], [c('x', 0, 'VERIFY')]).size).toBe(0)
  })

  it('prefers the closer amount and date', () => {
    const m = matchPendingRows(
      [p(1, -30_000, 'GAS STATION')],
      [c('far', -36_000, 'GAS STATION'), c('near', -30_000, 'GAS STATION')]
    )
    expect(m.get(1)).toBe('near')
  })

  it('needs the description when a side is undated', () => {
    expect(matchPendingRows([p(1, -1_000, 'ABC', 0)], [c('x', -1_000, 'XYZ')]).size).toBe(0)
    expect(
      matchPendingRows([p(1, -1_000, 'ABC STORE', 0)], [c('x', -1_000, 'ABC STORE')]).get(1)
    ).toBe('x')
  })
})
