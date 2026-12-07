// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAutoSessionTitle } from './use-auto-session-title'
import type { ReactNode } from 'react'
import { setSessionProfile } from '@/lib/session-scope'

afterEach(() => {
  cleanup()
  setSessionProfile(null)
  vi.unstubAllGlobals()
})

it('sends the scoped profile when generating a title for its session', async () => {
  setSessionProfile('hermes-switch')
  const fetchTitle = vi.fn<typeof fetch>().mockResolvedValue(new Response(null))
  vi.stubGlobal('fetch', fetchTitle)
  const queryClient = new QueryClient()
  const sessionKey = 'profile-owned-auto-title'

  renderHook(
    () =>
      useAutoSessionTitle({
        enabled: true,
        friendlyId: sessionKey,
        sessionKey,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'List my tools' }] },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'Here they are.' }],
          },
        ],
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  )

  await waitFor(() => expect(fetchTitle).toHaveBeenCalledTimes(1))
  const [url, request] = fetchTitle.mock.calls[0]
  expect(url).toBe('/api/sessions')
  expect(request?.method).toBe('PATCH')
  expect(JSON.parse(String(request?.body))).toEqual({
    friendlyId: sessionKey,
    sessionKey,
    label: 'List my tools',
    profile: 'hermes-switch',
  })
})
