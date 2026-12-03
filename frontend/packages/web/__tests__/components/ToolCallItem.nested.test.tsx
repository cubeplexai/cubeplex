import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ToolCallItem } from '@/components/chat/ToolCallItem'

vi.mock('@cubeplex/core', async () => {
  const actual = await vi.importActual<typeof import('@cubeplex/core')>('@cubeplex/core')
  return {
    ...actual,
    useMcpToolRegistryStore: (selector: (state: { lookup: () => null }) => unknown) =>
      selector({ lookup: () => null }),
    useToolDetailStore: (selector: (state: { open: () => void }) => unknown) =>
      selector({ open: () => undefined }),
  }
})

vi.mock('@/hooks/useNowSeconds', () => ({
  useNowSeconds: () => Date.now(),
}))

describe('ToolCallItem nested steps', () => {
  it('renders live steps under the command and falls back to refreshed details', () => {
    const { rerender } = render(
      <ToolCallItem
        name="execute"
        arguments={{ command: 'python script.py' }}
        toolCallId="tc-parent"
        isPending={false}
        toolResult={{
          content: 'ok',
          receivedAt: 2_000,
          startedAt: 1_000,
          nestedSteps: [
            { kind: 'tool', name: 'read', phase: 'end', step_id: 's1', summary: 'notes.md' },
            { kind: 'llm', name: 'llm.generate', phase: 'start', step_id: 's2', summary: '' },
          ],
        }}
      />,
    )

    expect(screen.getByText('read')).toBeInTheDocument()
    expect(screen.getByText('notes.md')).toBeInTheDocument()
    expect(screen.getByText('llm.generate')).toBeInTheDocument()
    expect(screen.getByText('running')).toBeInTheDocument()

    rerender(
      <ToolCallItem
        name="execute"
        arguments={{ command: 'python script.py' }}
        toolCallId="tc-parent"
        isPending={false}
        toolResult={{
          content: 'ok',
          receivedAt: 2_000,
          startedAt: 1_000,
          details: {
            nested_steps: [
              { kind: 'tool', name: 'datetime', phase: 'error', step_id: 's3', summary: 'denied' },
            ],
          },
        }}
      />,
    )

    expect(screen.getByText('datetime')).toBeInTheDocument()
    expect(screen.getByText('failed')).toBeInTheDocument()
    expect(screen.getByText('denied')).toBeInTheDocument()
  })
})
