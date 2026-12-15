// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import * as React from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider } from '@molecule/app-i18n'
import { I18nProvider } from '@molecule/app-react'

import { EmbeddableChatLauncher } from '../EmbeddableChatLauncher.js'
import { EmbeddableChatPanel } from '../EmbeddableChatPanel.js'
import { EmbeddableChatWidget } from '../EmbeddableChatWidget.js'
import { mountEmbeddableChatWidget } from '../mount.js'
import type { EmbeddableChatWidgetConfig } from '../types.js'

/**
 * Wrap children in an I18nProvider so `useTranslation()` resolves to the
 * default-value fallbacks specified throughout the widget.
 *
 * @param props Wrapper props.
 * @param props.children React children.
 */
function Wrap({ children }: { children: ReactNode }): React.ReactElement {
  return <I18nProvider provider={createSimpleI18nProvider('en')}>{children}</I18nProvider>
}

afterEach(() => {
  cleanup()
})

/**
 * Build a fake fetch that returns an SSE stream pushing the given chunks
 * one at a time. Each chunk is encoded as a single `data:` line. After
 * all chunks have been pushed the stream closes — the widget treats that
 * as end-of-stream.
 *
 * @param chunks SSE-encoded payloads to emit (raw delta strings).
 */
function makeStreamingFetch(chunks: string[]): typeof fetch {
  return vi.fn<typeof fetch>(async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        for (const c of chunks) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: 'content', delta: c })}\n\n`),
          )
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done' })}\n\n`))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  })
}

/**
 * Build a fake fetch that fails the HTTP request.
 */
function makeErrorFetch(): typeof fetch {
  return vi.fn<typeof fetch>(async () => new Response('boom', { status: 500 }))
}

/** Build a config with a mocked fetch impl. */
function configWith(fetchImpl: typeof fetch): EmbeddableChatWidgetConfig {
  return {
    apiBaseUrl: 'https://api.example.com',
    brandName: 'Acme',
    fetchImpl,
  }
}

describe('<EmbeddableChatWidget>', () => {
  it('renders the launcher when collapsed', () => {
    render(
      <Wrap>
        <EmbeddableChatWidget config={configWith(makeStreamingFetch([]))} />
      </Wrap>,
    )
    const launcher = document.querySelector('[data-mol-id="embeddable-chat-launcher"]')
    expect(launcher).not.toBeNull()
    expect(document.querySelector('[data-mol-id="embeddable-chat-panel"]')).toBeNull()
  })

  it('expands to the panel when the launcher is clicked, and collapses again', () => {
    render(
      <Wrap>
        <EmbeddableChatWidget config={configWith(makeStreamingFetch([]))} />
      </Wrap>,
    )
    const launcher = document.querySelector(
      '[data-mol-id="embeddable-chat-launcher"]',
    ) as HTMLElement
    fireEvent.click(launcher)
    expect(document.querySelector('[data-mol-id="embeddable-chat-panel"]')).not.toBeNull()
    expect(document.querySelector('[data-mol-id="embeddable-chat-launcher"]')).toBeNull()
    const close = document.querySelector('[data-mol-id="embeddable-chat-close"]') as HTMLElement
    fireEvent.click(close)
    expect(document.querySelector('[data-mol-id="embeddable-chat-panel"]')).toBeNull()
    expect(document.querySelector('[data-mol-id="embeddable-chat-launcher"]')).not.toBeNull()
  })

  it('sends a message and renders streamed deltas in order', async () => {
    const fetchImpl = makeStreamingFetch(['Hello', ', world', '!'])
    render(
      <Wrap>
        <EmbeddableChatWidget config={configWith(fetchImpl)} defaultOpen />
      </Wrap>,
    )
    const input = document.querySelector(
      '[data-mol-id="embeddable-chat-input"]',
    ) as HTMLTextAreaElement
    const send = document.querySelector('[data-mol-id="embeddable-chat-send"]') as HTMLButtonElement
    expect(input).not.toBeNull()
    fireEvent.change(input, { target: { value: 'Hi there' } })
    await act(async () => {
      fireEvent.click(send)
    })
    // The user message should be in the transcript.
    expect(document.querySelector('[data-mol-id="embeddable-chat-message-user"]')).not.toBeNull()
    // And the assistant message should have all three deltas concatenated.
    await waitFor(() => {
      expect(screen.getByText('Hello, world!')).toBeDefined()
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init = {}] = vi.mocked(fetchImpl).mock.calls[0]
    expect(url).toBe('https://api.example.com/chat')
    expect(init.method).toBe('POST')
    // Wire contract: only the latest user message is posted (no history/id/auth).
    expect(JSON.parse(init.body as string)).toEqual({ message: 'Hi there' })
    // Wire contract: SSE is requested via the Accept header.
    expect((init.headers as Record<string, string>).Accept).toBe('text/event-stream')
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
  })

  it('shows an error message when the backend returns a non-OK response', async () => {
    const fetchImpl = makeErrorFetch()
    render(
      <Wrap>
        <EmbeddableChatWidget config={configWith(fetchImpl)} defaultOpen />
      </Wrap>,
    )
    const input = document.querySelector(
      '[data-mol-id="embeddable-chat-input"]',
    ) as HTMLTextAreaElement
    const send = document.querySelector('[data-mol-id="embeddable-chat-send"]') as HTMLButtonElement
    fireEvent.change(input, { target: { value: 'fail please' } })
    await act(async () => {
      fireEvent.click(send)
    })
    await waitFor(() => {
      const err = document.querySelector('[data-mol-id="embeddable-chat-error"]')
      expect(err).not.toBeNull()
    })
  })

  it('does not send when the input is empty', async () => {
    const fetchImpl = makeStreamingFetch(['x'])
    render(
      <Wrap>
        <EmbeddableChatWidget config={configWith(fetchImpl)} defaultOpen />
      </Wrap>,
    )
    const send = document.querySelector('[data-mol-id="embeddable-chat-send"]') as HTMLButtonElement
    expect(send.disabled).toBe(true)
    await act(async () => {
      fireEvent.click(send)
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('honours position=bottom-left in the launcher styles', () => {
    render(
      <Wrap>
        <EmbeddableChatWidget
          config={{ ...configWith(makeStreamingFetch([])), position: 'bottom-left' }}
        />
      </Wrap>,
    )
    const launcher = document.querySelector(
      '[data-mol-id="embeddable-chat-launcher"]',
    ) as HTMLElement
    expect(launcher.style.left).toBe('24px')
    expect(launcher.style.right).toBe('')
  })

  it('renders custom children and className on EmbeddableChatLauncher', () => {
    render(
      <Wrap>
        <EmbeddableChatLauncher
          visible
          onOpen={() => {}}
          position="bottom-right"
          className="launcher-custom"
        >
          <span data-custom-launcher="">Help</span>
        </EmbeddableChatLauncher>
      </Wrap>,
    )
    const launcher = document.querySelector(
      '[data-mol-id="embeddable-chat-launcher"]',
    ) as HTMLElement
    expect(launcher.className).toContain('launcher-custom')
    expect(launcher.querySelector('[data-custom-launcher]')?.textContent).toBe('Help')
    expect(launcher.querySelector('svg')).toBeNull()
  })

  it('renders custom children and className on EmbeddableChatPanel and EmbeddableChatWidget', () => {
    const cfg = configWith(makeStreamingFetch([]))
    const { unmount } = render(
      <Wrap>
        <EmbeddableChatPanel
          visible
          onClose={() => {}}
          position="bottom-right"
          config={cfg}
          className="panel-custom"
        >
          <div data-panel-extra="">Disclaimer</div>
        </EmbeddableChatPanel>
      </Wrap>,
    )
    const panel = document.querySelector('[data-mol-id="embeddable-chat-panel"]') as HTMLElement
    expect(panel.className).toContain('panel-custom')
    expect(panel.querySelector('[data-panel-extra]')?.textContent).toBe('Disclaimer')
    unmount()

    render(
      <Wrap>
        <EmbeddableChatWidget config={cfg} defaultOpen className="widget-custom">
          <div data-widget-extra="">Quick replies</div>
        </EmbeddableChatWidget>
      </Wrap>,
    )
    const widgetPanel = document.querySelector(
      '[data-mol-id="embeddable-chat-panel"]',
    ) as HTMLElement
    expect(widgetPanel.className).toContain('widget-custom')
    expect(widgetPanel.querySelector('[data-widget-extra]')?.textContent).toBe('Quick replies')
  })
})

describe('<EmbeddableChatWidget> on a bare page (no molecule providers)', () => {
  // NOTE: these tests deliberately render WITHOUT <Wrap> (no I18nProvider) and
  // never call setClassMap() — this file wires no test setup, so no ClassMap
  // bond exists. This reproduces a bare third-party host page; the widget must
  // NOT throw and must render English defaults + inline styling.

  it('renders the launcher without any provider and does not throw', () => {
    expect(() =>
      render(<EmbeddableChatWidget config={configWith(makeStreamingFetch([]))} />),
    ).not.toThrow()
    expect(document.querySelector('[data-mol-id="embeddable-chat-launcher"]')).not.toBeNull()
  })

  it('expands to a panel with English default labels and no provider', () => {
    render(<EmbeddableChatWidget config={configWith(makeStreamingFetch([]))} defaultOpen />)
    expect(document.querySelector('[data-mol-id="embeddable-chat-panel"]')).not.toBeNull()
    // Interpolated defaultValue (brandName substituted) is used with no i18n bond.
    expect(screen.getByText('Chat with Acme')).toBeDefined()
    expect(screen.getByText('Ask a question to get started.')).toBeDefined()
    const input = document.querySelector(
      '[data-mol-id="embeddable-chat-input"]',
    ) as HTMLTextAreaElement
    expect(input.placeholder).toBe('Type your message…')
  })

  it('streams a reply on a bare page (no provider) without throwing', async () => {
    const fetchImpl = makeStreamingFetch(['Bare ', 'page ', 'works'])
    render(<EmbeddableChatWidget config={configWith(fetchImpl)} defaultOpen />)
    const input = document.querySelector(
      '[data-mol-id="embeddable-chat-input"]',
    ) as HTMLTextAreaElement
    const send = document.querySelector('[data-mol-id="embeddable-chat-send"]') as HTMLButtonElement
    fireEvent.change(input, { target: { value: 'Hi' } })
    await act(async () => {
      fireEvent.click(send)
    })
    await waitFor(() => {
      expect(screen.getByText('Bare page works')).toBeDefined()
    })
  })
})

describe('mountEmbeddableChatWidget', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  afterEach(() => {
    if (root) {
      act(() => root?.unmount())
      root = undefined
    }
    container?.remove()
  })

  it('mounts into a bare container (no providers) and renders the launcher', () => {
    container = document.createElement('div')
    container.id = 'molecule-chat-widget'
    document.body.appendChild(container)
    expect(() => {
      act(() => {
        root = mountEmbeddableChatWidget(container, configWith(makeStreamingFetch([])))
      })
    }).not.toThrow()
    expect(container.querySelector('[data-mol-id="embeddable-chat-launcher"]')).not.toBeNull()
  })

  it('accepts a CSS selector for the container', () => {
    container = document.createElement('div')
    container.id = 'via-selector'
    document.body.appendChild(container)
    act(() => {
      root = mountEmbeddableChatWidget('#via-selector', configWith(makeStreamingFetch([])), {
        defaultOpen: true,
      })
    })
    expect(container.querySelector('[data-mol-id="embeddable-chat-panel"]')).not.toBeNull()
  })

  it('throws a clear error when the selector matches no element', () => {
    expect(() =>
      mountEmbeddableChatWidget('#does-not-exist', configWith(makeStreamingFetch([]))),
    ).toThrow(/no element found/)
  })
})
