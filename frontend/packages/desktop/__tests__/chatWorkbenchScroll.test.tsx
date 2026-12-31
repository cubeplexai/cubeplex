// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@cubeplex/core'
import { ChatWorkbench } from '../renderer/src/components/ChatWorkbench'

// React 19 requires this flag for act() in non-RTL jsdom tests.
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeMessage(id: string, role: 'user' | 'assistant', text: string): Message {
  return {
    id,
    role,
    content: text ? [{ type: 'text', text }] : [],
    timestamp: 1700000000,
  }
}

class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  callback: ResizeObserverCallback
  observed: Element[] = []

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    MockResizeObserver.instances.push(this)
  }

  observe(target: Element) {
    this.observed.push(target)
  }

  unobserve(target: Element) {
    this.observed = this.observed.filter((el) => el !== target)
  }

  disconnect() {
    this.observed = []
  }

  trigger() {
    this.callback([], this as unknown as ResizeObserver)
  }
}

function setScrollerMetrics(
  el: HTMLElement,
  metrics: { scrollHeight: number; clientHeight: number; scrollTop?: number },
) {
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => metrics.scrollHeight,
  })
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => metrics.clientHeight,
  })
  if (metrics.scrollTop !== undefined) {
    el.scrollTop = metrics.scrollTop
  }
}

describe('ChatWorkbench auto-scroll on follow-up and streaming', () => {
  let container: HTMLDivElement
  let root: Root
  const origResizeObserver = globalThis.ResizeObserver
  const origRAF = globalThis.requestAnimationFrame

  beforeEach(() => {
    MockResizeObserver.instances = []
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }) as typeof requestAnimationFrame
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    globalThis.ResizeObserver = origResizeObserver
    globalThis.requestAnimationFrame = origRAF
  })

  function renderWorkbench(props: {
    messages: Message[]
    isStreaming: boolean
    loadingMessages?: boolean
  }) {
    return (
      <ChatWorkbench
        workspaceId="ws_1"
        conversationId="conv_1"
        title="Test Chat"
        messages={props.messages}
        loadingMessages={props.loadingMessages ?? false}
        hasOlderMessages={false}
        loadingOlderMessages={false}
        onLoadEarlier={vi.fn()}
        isStreaming={props.isStreaming}
        statusPhase="idle"
        executionTarget="cloud_sandbox"
        onChangeExecutionTarget={vi.fn()}
        approvalMode="ask"
        onChangeApprovalMode={vi.fn()}
        hasLocalDevice={false}
        platform="macos"
        rightPanelOpen={false}
        onToggleRightPanel={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
        onStop={vi.fn()}
        error={null}
        onOpenExternalUrl={vi.fn()}
        baseUrl="http://localhost:8000"
        apiClient={null}
      />
    )
  }

  function getScroller(): HTMLDivElement {
    const el = container.querySelector<HTMLDivElement>('div.flex-1.overflow-y-auto')
    if (!el) throw new Error('Could not find message scroller element')
    return el
  }

  it('scrolls to bottom when a follow-up question adds more than 140px of height', async () => {
    const initialMessages = [
      makeMessage('u1', 'user', 'First question'),
      makeMessage('a1', 'assistant', 'Long first answer'),
    ]

    await act(async () => {
      root.render(renderWorkbench({ messages: initialMessages, isStreaming: false }))
    })

    const scroller = getScroller()
    const metrics = { scrollHeight: 1200, clientHeight: 500, scrollTop: 700 }
    setScrollerMetrics(scroller, metrics)

    // Follow-up submitted: user message + assistant placeholder increase scrollHeight by 220px (> 140px).
    metrics.scrollHeight = 1420
    const nextMessages = [
      ...initialMessages,
      makeMessage('u2', 'user', 'Follow-up question with multiple lines'),
      makeMessage('a2', 'assistant', ''),
    ]

    await act(async () => {
      root.render(renderWorkbench({ messages: nextMessages, isStreaming: true }))
    })

    expect(scroller.scrollTop).toBe(1420)
  })

  it('scrolls to bottom on follow-up even if the user had scrolled up to read earlier messages', async () => {
    const initialMessages = [
      makeMessage('u1', 'user', 'First question'),
      makeMessage('a1', 'assistant', 'Long first answer'),
    ]

    await act(async () => {
      root.render(renderWorkbench({ messages: initialMessages, isStreaming: false }))
    })

    const scroller = getScroller()
    const metrics = { scrollHeight: 1200, clientHeight: 500, scrollTop: 150 }
    setScrollerMetrics(scroller, metrics)

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'))
    })

    metrics.scrollHeight = 1450
    const nextMessages = [
      ...initialMessages,
      makeMessage('u2', 'user', 'Follow-up after reading history'),
      makeMessage('a2', 'assistant', ''),
    ]

    await act(async () => {
      root.render(renderWorkbench({ messages: nextMessages, isStreaming: true }))
    })

    expect(scroller.scrollTop).toBe(1450)
  })

  it('keeps pinning across large streaming chunks, stops when user scrolls up, and resumes at bottom', async () => {
    const initialMessages = [
      makeMessage('u1', 'user', 'First question'),
      makeMessage('a1', 'assistant', 'Streaming start'),
    ]

    await act(async () => {
      root.render(renderWorkbench({ messages: initialMessages, isStreaming: true }))
    })

    const scroller = getScroller()
    const metrics = { scrollHeight: 1200, clientHeight: 500, scrollTop: 700 }
    setScrollerMetrics(scroller, metrics)

    // Large streaming chunk (+300px) while user is pinned at bottom -> stays pinned.
    metrics.scrollHeight = 1500
    await act(async () => {
      root.render(
        renderWorkbench({
          messages: [
            initialMessages[0],
            makeMessage('a1', 'assistant', 'Streaming start\n\nBig code block'),
          ],
          isStreaming: true,
        }),
      )
    })
    expect(scroller.scrollTop).toBe(1500)

    // User scrolls up to read earlier content -> auto-scroll disengages.
    scroller.scrollTop = 300
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'))
    })

    metrics.scrollHeight = 1750
    await act(async () => {
      root.render(
        renderWorkbench({
          messages: [
            initialMessages[0],
            makeMessage('a1', 'assistant', 'Streaming start\n\nBig code block\nMore output'),
          ],
          isStreaming: true,
        }),
      )
    })
    expect(scroller.scrollTop).toBe(300)

    // User scrolls back near the bottom -> auto-scroll re-engages.
    scroller.scrollTop = 1220
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'))
    })

    metrics.scrollHeight = 1950
    await act(async () => {
      root.render(
        renderWorkbench({
          messages: [
            initialMessages[0],
            makeMessage('a1', 'assistant', 'Streaming start\n\nBig code block\nMore output\nDone'),
          ],
          isStreaming: true,
        }),
      )
    })
    expect(scroller.scrollTop).toBe(1950)
  })

  it('follows content growth via ResizeObserver after initial loading finishes', async () => {
    await act(async () => {
      root.render(renderWorkbench({ messages: [], isStreaming: false, loadingMessages: true }))
    })

    await act(async () => {
      root.render(
        renderWorkbench({
          messages: [
            makeMessage('u1', 'user', 'Show me a chart'),
            makeMessage('a1', 'assistant', 'Here it is'),
          ],
          isStreaming: false,
          loadingMessages: false,
        }),
      )
    })

    const scroller = getScroller()
    const metrics = { scrollHeight: 1000, clientHeight: 500, scrollTop: 500 }
    setScrollerMetrics(scroller, metrics)

    // Simulate an image or Mermaid diagram expanding after render.
    metrics.scrollHeight = 1320
    await act(async () => {
      for (const observer of MockResizeObserver.instances) {
        observer.trigger()
      }
    })

    expect(scroller.scrollTop).toBe(1320)
  })
})
