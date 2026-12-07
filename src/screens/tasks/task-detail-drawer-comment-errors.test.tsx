// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaskDetailDrawer } from './task-detail-drawer'
import type { HermesKanbanTask } from '@/lib/hermes-kanban-types'

const task = {
  id: 't_1',
  title: 'A task',
  status: 'todo',
  priority: 0,
  created_at: 0,
} as unknown as HermesKanbanTask

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status })

async function sendComment(post: () => Promise<Response>) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) =>
      url.endsWith('/comments') && init?.method === 'POST'
        ? post()
        : Promise.resolve(
            json({ task, comments: [], events: [], runs: [], links: {} }),
          ),
    ),
  )
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TaskDetailDrawer task={task} onClose={() => {}} />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Comments' }))
  const box = await screen.findByPlaceholderText('Add a comment…')
  fireEvent.change(box, { target: { value: 'hello' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  return box as HTMLTextAreaElement
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('task comment post failures (#471)', () => {
  it('shows an error when the server rejects the comment', async () => {
    const box = await sendComment(() =>
      Promise.resolve(json({ error: 'nope' }, 503)),
    )
    expect((await screen.findByRole('alert')).textContent).toContain('503')
    expect(box.value).toBe('hello')
  })

  it('shows an error when the network request throws', async () => {
    const box = await sendComment(() =>
      Promise.reject(new TypeError('Failed to fetch')),
    )
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Failed to fetch',
    )
    expect(box.value).toBe('hello')
  })
})
