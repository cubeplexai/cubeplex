import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AssistantMessageContainer,
  ComposerSendButton,
  ComposerShell,
  ComposerStopButton,
  PromptCardGrid,
  StreamingDots,
  ThinkingBlock,
  ToolCallGroupShell,
  ToolCallRow,
  UserMessageBubble,
  formatDuration,
  getStreamingToolParamSummary,
  getToolParamSummary,
} from '../src'

afterEach(() => {
  cleanup()
})

describe('@cubeplex/ui chat primitives', () => {
  it('formats durations across milliseconds, seconds, and minutes', () => {
    expect(formatDuration(-5)).toBe('0s')
    expect(formatDuration(420)).toBe('0.4s')
    expect(formatDuration(12_000)).toBe('12s')
    expect(formatDuration(65_000)).toBe('1m5s')
    expect(formatDuration(120_000)).toBe('2m')
  })

  it('ThinkingBlock auto-collapses after streaming ends and toggles when clicked', () => {
    const { rerender } = render(
      <ThinkingBlock
        thinking="Inspecting files..."
        isStreaming
        labels={{ thinking: '思考中', thought: '已思考' }}
      />,
    )

    const toggle = screen.getByRole('button')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Inspecting files...')).toBeTruthy()

    rerender(
      <ThinkingBlock
        thinking="Inspecting files..."
        isStreaming={false}
        durationMs={2400}
        labels={{ thinking: '思考中', thought: '已思考' }}
      />,
    )

    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Inspecting files...')).toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Inspecting files...')).toBeTruthy()
  })

  it('ToolCallRow invokes onClick only when interactive and renders slot children', () => {
    const onClick = vi.fn()
    const { rerender } = render(
      <ToolCallRow
        icon={<span data-testid="icon" />}
        serverName="GitHub"
        displayName="List PRs"
        summary="open"
        status="success"
        durationLabel="0.3s"
        interactive
        onClick={onClick}
      >
        <div data-testid="drawer">details</div>
      </ToolCallRow>,
    )

    fireEvent.click(screen.getByRole('button'))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('drawer')).toBeTruthy()

    rerender(
      <ToolCallRow
        icon={<span data-testid="icon" />}
        displayName="List PRs"
        status="pending"
        interactive={false}
        onClick={onClick}
      />,
    )
    expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true)
  })

  it('ComposerShell renders all slots and send/stop buttons trigger callbacks', () => {
    const onSend = vi.fn()
    const onStop = vi.fn()
    render(
      <ComposerShell
        overlays={<div data-testid="overlay">slash</div>}
        header={<div data-testid="header">chips</div>}
        leftActions={<div data-testid="left">left</div>}
        rightActions={
          <>
            <ComposerSendButton onClick={onSend} active />
            <ComposerStopButton onClick={onStop} />
          </>
        }
      >
        <textarea aria-label="input" />
      </ComposerShell>,
    )

    expect(screen.getByTestId('overlay')).toBeTruthy()
    expect(screen.getByTestId('header')).toBeTruthy()
    expect(screen.getByTestId('left')).toBeTruthy()
    fireEvent.click(screen.getByTestId('send-button'))
    fireEvent.click(screen.getByTestId('stop-button'))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('renders UserMessageBubble, AssistantMessageContainer, StreamingDots, and PromptCardGrid', () => {
    const onSelect = vi.fn()
    render(
      <div>
        <UserMessageBubble attachments={<span>att</span>} meta={<span>copy</span>}>
          Hello
        </UserMessageBubble>
        <AssistantMessageContainer
          meta={<span>meta</span>}
          streamingIndicator={<StreamingDots statusText="Preparing sandbox..." />}
        >
          Reply
        </AssistantMessageContainer>
        <PromptCardGrid
          items={[
            {
              id: 'doc',
              icon: <span />,
              title: 'Draft doc',
              description: 'Write a spec',
              prompt: 'Draft a design doc',
            },
          ]}
          onSelect={onSelect}
        />
      </div>,
    )

    expect(screen.getByText('Hello')).toBeTruthy()
    expect(screen.getByText('Reply')).toBeTruthy()
    expect(screen.getByText('Preparing sandbox...')).toBeTruthy()
    fireEvent.click(screen.getByText('Draft doc'))
    expect(onSelect).toHaveBeenCalledWith('Draft a design doc')
  })

  it('prefers description over command for execute and avoids dumping raw streaming execute args', () => {
    expect(
      getToolParamSummary('execute', {
        description: 'Run unit tests',
        command: 'pnpm --filter @cubeplex/ui test',
      }),
    ).toBe('Run unit tests')
    expect(getToolParamSummary('execute', { command: 'ls -la' })).toBe('ls -la')
    expect(
      getStreamingToolParamSummary('execute', '{"description":"Check git status","command":"git'),
    ).toBe('Check git status')
    expect(getStreamingToolParamSummary('execute', '{"command":"rm -rf /tmp/foo')).toBe('')
  })

  it('ToolCallGroupShell collapses completed multi-tool groups and toggles on click', () => {
    render(
      <ToolCallGroupShell collapsible isStreaming={false} summaryLabel="2 tool calls · 2 done">
        <div data-testid="child-tool">tool 1</div>
      </ToolCallGroupShell>,
    )

    expect(screen.queryByTestId('child-tool')).toBeNull()
    const toggle = screen.getByRole('button', { name: '2 tool calls · 2 done' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('child-tool')).toBeTruthy()
  })
})
