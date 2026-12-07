// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CronDetailDrawer } from './cron-detail-drawer'
import type { ClaudeJob } from '@/lib/jobs-api'

const toastMock = vi.fn()

vi.mock('@/components/ui/toast', () => ({
  toast: (...args: Array<unknown>) => toastMock(...args),
}))

const SAMPLE_JOB: ClaudeJob = {
  id: 'job-1',
  name: 'Nightly summary',
  prompt: 'Summarize today alerts',
  schedule: { cron_expression: '0 2 * * *' },
  enabled: true,
  state: 'active',
}

function renderDrawer() {
  render(
    <CronDetailDrawer
      job={SAMPLE_JOB}
      open={true}
      onClose={vi.fn()}
      onEdit={vi.fn()}
      onTrigger={vi.fn()}
      onPause={vi.fn()}
      onResume={vi.fn()}
      onDelete={vi.fn()}
    />,
  )
}

afterEach(() => {
  cleanup()
  toastMock.mockReset()
  vi.restoreAllMocks()
})

describe('CronDetailDrawer prompt copy (#472)', () => {
  it('falls back when navigator.clipboard is undefined and shows Prompt copied toast', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    })
    const execCommand = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
      writable: true,
    })

    renderDrawer()
    fireEvent.click(screen.getByRole('button', { name: 'Prompt' }))
    fireEvent.click(screen.getByRole('button', { name: /Copy/i }))

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith('Prompt copied')
    })
    expect(execCommand).toHaveBeenCalledWith('copy')
  })

  it('shows an error toast when clipboard access fails', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: vi.fn(() => Promise.reject(new Error('NotAllowedError'))),
      },
      configurable: true,
    })
    Object.defineProperty(document, 'execCommand', {
      value: vi.fn(() => false),
      configurable: true,
      writable: true,
    })

    renderDrawer()
    fireEvent.click(screen.getByRole('button', { name: 'Prompt' }))
    fireEvent.click(screen.getByRole('button', { name: /Copy/i }))

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith('Failed to copy prompt', {
        type: 'error',
      })
    })
  })
})
