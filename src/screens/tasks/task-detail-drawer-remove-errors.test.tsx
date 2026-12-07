// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaskDetailDrawer } from './task-detail-drawer'
import type { HermesKanbanTask } from '@/lib/hermes-kanban-types'

const api = vi.hoisted(() => ({ deleteTask: vi.fn(), hardDeleteTask: vi.fn() }))

vi.mock('@/lib/tasks-api', async (importOriginal) => ({
  ...(await importOriginal()),
  ...api,
}))

function open(status: 'todo' | 'archived', onClose = vi.fn()) {
  const task = {
    id: 't_1',
    title: 'A task',
    status,
    priority: 0,
    created_at: 0,
  } as unknown as HermesKanbanTask
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => {})),
  )
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TaskDetailDrawer task={task} onClose={onClose} />
    </QueryClientProvider>,
  )
  return onClose
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('task archive and delete failures (#470)', () => {
  it('shows an error when archiving fails', async () => {
    api.deleteTask.mockRejectedValue(new Error('archive refused'))
    const onClose = open('todo')
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    expect((await screen.findByRole('alert')).textContent).toContain(
      'archive refused',
    )
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows an error when permanent delete fails', async () => {
    api.hardDeleteTask.mockRejectedValue(new Error('delete refused'))
    const onClose = open('archived')
    fireEvent.click(screen.getByRole('button', { name: /Delete permanently/ }))
    expect((await screen.findByRole('alert')).textContent).toContain(
      'delete refused',
    )
    expect(onClose).not.toHaveBeenCalled()
  })
})
