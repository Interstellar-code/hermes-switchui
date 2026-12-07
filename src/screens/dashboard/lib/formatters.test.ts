import { describe, expect, it } from 'vitest'
import { formatModelName } from './formatters'

describe('formatModelName GPT versions (#476)', () => {
  it('does not read a snapshot or date suffix as a minor version', () => {
    expect(formatModelName('gpt-4-0613')).toBe('GPT-4')
    expect(formatModelName('openai/gpt-5-2025-08-07')).toBe('GPT-5')
  })

  it('keeps real minor versions', () => {
    expect(formatModelName('gpt-4.1')).toBe('GPT-4.1')
    expect(formatModelName('gpt-5-4')).toBe('GPT-5.4')
    expect(formatModelName('gpt-5.4-2026-03-05')).toBe('GPT-5.4')
  })
})
