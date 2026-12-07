// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BoardsScreen } from './boards-screen'
import type { BoardMeta } from '@/lib/hermes-kanban-types'

const mockBoard: BoardMeta = {
  slug: 'ops',
  name: 'Operations',
  description: 'Active ops board',
  icon: '',
  color: '#00ff41',
  created_at: Math.floor((Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000),
  archived: false,
  db_path: '/tmp/ops.db',
  is_current: true,
  counts: { running: 3, done: 12 },
  total: 15,
}

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock('@/hooks/use-page-title', () => ({
  usePageTitle: vi.fn(),
}))

vi.mock('@/lib/boards-api', () => ({
  useBoards: () => ({
    data: { boards: [mockBoard], current: 'ops' },
    isLoading: false,
    isError: false,
    error: null,
  }),
  useCreateBoard: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateBoard: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteBoard: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSwitchBoard: () => ({ mutateAsync: vi.fn(), isPending: false }),
}))

vi.mock('@/components/ui/toast', () => ({
  toast: vi.fn(),
}))

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

describe('BoardsScreen timestamp labels (#473)', () => {
  it('labels the list view created_at column as Created instead of Last Activity', () => {
    render(<BoardsScreen />)

    expect(
      screen.queryByRole('columnheader', { name: /last activity/i }),
    ).toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Created' })).toBeTruthy()
  })

  it('labels the drawer footer created_at timestamp as Created instead of Last activity', () => {
    render(<BoardsScreen />)

    fireEvent.click(screen.getByRole('button', { name: 'Open' }))

    const dialog = screen.getByRole('dialog', { name: 'Operations' })
    expect(dialog.textContent).not.toMatch(/last activity:/i)
    expect(dialog.textContent).toContain('Created: 10 days ago')
  })
})
