// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileExplorerSidebar } from './file-explorer-sidebar'

vi.mock('./file-preview-dialog', () => ({ default: () => null }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('FileExplorerSidebar upload (#457)', () => {
  it('refreshes the tree when a later file fails to upload', async () => {
    const entries: Array<{ name: string; path: string; type: 'file' }> = []
    let uploads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method !== 'POST') {
          return Promise.resolve(new Response(JSON.stringify({ entries })))
        }
        uploads += 1
        if (uploads > 1) {
          return Promise.resolve(new Response('', { status: 413 }))
        }
        entries.push({ name: 'first.txt', path: 'first.txt', type: 'file' })
        return Promise.resolve(new Response('{}'))
      }),
    )

    const { container } = render(
      <FileExplorerSidebar
        collapsed={false}
        onToggle={vi.fn()}
        onInsertReference={vi.fn()}
        onAttachImage={vi.fn()}
        onAttachFile={vi.fn()}
      />,
    )
    const input = container.querySelector('input[type="file"]')!
    fireEvent.change(input, {
      target: {
        files: [new File(['a'], 'first.txt'), new File(['b'], 'second.txt')],
      },
    })

    await screen.findByText('Upload failed: HTTP 413')
    expect(await screen.findByText('first.txt')).toBeTruthy()
  })
})
