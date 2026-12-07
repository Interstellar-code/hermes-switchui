// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SectionApiKeys from './section-api-keys'
import {
  deleteEnv,
  deleteOAuth,
  getEnv,
  listOAuthProviders,
  putEnv,
  revealEnv,
} from '@/lib/hermes-client'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock('@/lib/hermes-client', () => ({
  getEnv: vi.fn(),
  listOAuthProviders: vi.fn(),
  putEnv: vi.fn(),
  revealEnv: vi.fn(),
  deleteEnv: vi.fn(),
  deleteOAuth: vi.fn(),
}))

vi.mock('@/components/ui/toast', () => ({
  toast: vi.fn(),
}))

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <SectionApiKeys />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.mocked(getEnv).mockResolvedValue({
    OPENAI_API_KEY: {
      is_password: true,
      is_set: true,
      redacted_value: 'sk-***old',
      description: 'OpenAI API Key',
    },
  })
  vi.mocked(listOAuthProviders).mockResolvedValue([])
  vi.mocked(revealEnv).mockResolvedValue({ value: 'sk-old-valid' })
  vi.mocked(putEnv).mockResolvedValue({ ok: true })
  vi.mocked(deleteEnv).mockResolvedValue({ ok: true })
  vi.mocked(deleteOAuth).mockResolvedValue({ ok: true } as Awaited<
    ReturnType<typeof deleteOAuth>
  >)

  vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('/api/credentials')) {
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, statuses: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    }
    if (url.includes('/api/providers/validate')) {
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, reachable: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    }
    return Promise.resolve(new Response('{}', { status: 200 }))
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('SectionApiKeys verification state (#469)', () => {
  it('clears the verified badge after editing and saving a new key value', async () => {
    renderSection()

    await screen.findByText('OpenAI API Key')
    expect(screen.getByText(/not verified this session/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Verify' }))

    await waitFor(() => {
      expect(screen.getByText(/· verified at /)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByPlaceholderText('Enter new value'), {
      target: { value: 'sk-new-unverified' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(putEnv).toHaveBeenCalledWith('OPENAI_API_KEY', 'sk-new-unverified')
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    })

    expect(screen.queryByText(/· verified at /)).toBeNull()
    expect(screen.getByText(/not verified this session/)).toBeTruthy()
  })

  it('keeps the verified badge when saving a new key value fails', async () => {
    vi.mocked(putEnv).mockRejectedValueOnce(new Error('network failure'))
    renderSection()

    await screen.findByText('OpenAI API Key')
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }))
    await waitFor(() => {
      expect(screen.getByText(/· verified at /)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByPlaceholderText('Enter new value'), {
      target: { value: 'sk-unsaved' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(putEnv).toHaveBeenCalledWith('OPENAI_API_KEY', 'sk-unsaved')
    })

    expect(screen.getByText(/· verified at /)).toBeTruthy()
  })
})
