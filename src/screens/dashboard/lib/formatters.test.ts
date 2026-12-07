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

describe('formatModelName Kimi versions (#477)', () => {
  it('takes the version from the model ID', () => {
    expect(formatModelName('kimi-k2-0905')).toBe('Kimi K2')
    expect(formatModelName('moonshotai/kimi-k2-thinking')).toBe('Kimi K2')
    expect(formatModelName('kimi-k3')).toBe('Kimi K3')
    expect(formatModelName('kimi-latest')).toBe('Kimi')
  })

  it('keeps K2.5 in its common spellings', () => {
    expect(formatModelName('kimi-k2.5')).toBe('Kimi K2.5')
    expect(formatModelName('kimi-k2-5')).toBe('Kimi K2.5')
    expect(formatModelName('kimi-k2p5')).toBe('Kimi K2.5')
  })
})
