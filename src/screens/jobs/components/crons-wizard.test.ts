import { describe, expect, it } from 'vitest'
import { parseCronHuman } from './crons-wizard'

describe('parseCronHuman step values (#467)', () => {
  it('describes a minute step as a repeat interval', () => {
    expect(parseCronHuman('*/5 * * * *')).toBe('Every 5 minutes')
    expect(parseCronHuman('*/15 * * * *')).toBe('Every 15 minutes')
  })

  it('shows no description rather than a wrong one', () => {
    expect(parseCronHuman('*/15 9 * * *')).toBe('')
    expect(parseCronHuman('0 */2 * * *')).toBe('')
    expect(parseCronHuman('*/5 * * * 1')).toBe('')
    expect(parseCronHuman('*/45 * * * *')).toBe('')
    expect(parseCronHuman('0,30 * * * *')).toBe('')
    expect(parseCronHuman('* 9 * * *')).toBe('')
  })

  it('keeps the plain-number descriptions', () => {
    expect(parseCronHuman('* * * * *')).toBe('Every minute')
    expect(parseCronHuman('5 * * * *')).toBe('Every hour at :05')
    expect(parseCronHuman('0 9 * * *')).toBe('Daily at 09:00')
    expect(parseCronHuman('0 9 * * 1')).toBe('Weekly (Mon)')
    expect(parseCronHuman('0 9 1 * *')).toBe('Monthly on day 1')
  })
})
