// @vitest-environment jsdom
/**
 * The sandbox's own text goes through i18n — the Solid port of
 * `@molecule/app-chatbot-tester-react/src/__tests__/i18n.test.ts`: the same
 * test names and the same assertions. The composer placeholder, the send
 * label and the bot picker's label each render the bonded provider's value
 * for their `chatbotTester.*` key by default, and an explicit prop still
 * overrides the translation.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get: (_t, p) =>
          typeof p === 'string' && p === 'cn'
            ? (...args: unknown[]) => args.filter(Boolean).join(' ')
            : (...args: unknown[]) => `mock-${String(p)}-${args.join('-')}`,
      },
    ),
}))

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

const {
  ChatbotTester,
  ChatbotTesterBotBar,
  ChatbotTesterEmptyState,
  ChatbotTesterError,
  ChatbotTesterInput,
  ChatbotTesterMessages,
} = await import('../index.js')

/** The marker translations the bonded provider carries for the three keys. */
const MARKERS = {
  'chatbotTester.placeholder.message': 'Nachricht eingeben',
  'chatbotTester.label.send': 'Abschicken',
  'chatbotTester.label.testBot': 'Bot auswählen',
} as const

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  // Reset the global i18n singleton to a clean English provider so a bonded
  // override registered in one test can't bleed into the next.
  setProvider(createSimpleI18nProvider('en'))
})

/**
 * Renders a component and returns the markup it produced.
 *
 * @param component - The component under test.
 * @param props - Its props.
 * @returns The rendered markup.
 */
const renderMarkup = <P extends object>(component: (props: P) => JSX.Element, props: P): string => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const wrapper = () => component(props)
  disposers.push(render(wrapper, container))
  return container.innerHTML
}

/** Bonds the provider with the marker translations. */
const bondMarkers = (): void => {
  setProvider(
    createSimpleI18nProvider('en', [{ code: 'en', name: 'English', translations: { ...MARKERS } }]),
  )
}

describe('ChatbotTesterInput text', () => {
  it('takes the composer placeholder through i18n by default', () => {
    bondMarkers()
    const markup = renderMarkup(ChatbotTesterInput, {
      value: '',
      onChange: () => {},
      onSend: () => {},
    })
    expect(markup).toContain(`placeholder="${MARKERS['chatbotTester.placeholder.message']}"`)
    expect(markup).not.toContain('Type a message…')
  })

  it('takes the send label through i18n by default', () => {
    bondMarkers()
    const markup = renderMarkup(ChatbotTesterInput, {
      value: '',
      onChange: () => {},
      onSend: () => {},
    })
    expect(markup).toContain(`>${MARKERS['chatbotTester.label.send']}</button>`)
    expect(markup).not.toContain('>Send</button>')
  })

  it('keeps the caller’s placeholder and send label', () => {
    bondMarkers()
    const markup = renderMarkup(ChatbotTesterInput, {
      value: '',
      onChange: () => {},
      onSend: () => {},
      placeholder: 'Ask away',
      sendLabel: 'Go',
    })
    expect(markup).toContain('placeholder="Ask away"')
    expect(markup).toContain('>Go</button>')
    expect(markup).not.toContain('Nachricht eingeben')
    expect(markup).not.toContain('Abschicken')
  })
})

describe('ChatbotTester text', () => {
  it('takes the bot picker label through i18n by default', () => {
    bondMarkers()
    const markup = renderMarkup(ChatbotTester, {
      messages: [],
      onSend: () => {},
      bots: [{ id: 'b1' }, { id: 'b2' }],
    })
    expect(markup).toContain(`>${MARKERS['chatbotTester.label.testBot']}</label>`)
    expect(markup).not.toContain('Test bot')
  })

  it('keeps the caller’s bot picker label', () => {
    bondMarkers()
    const markup = renderMarkup(ChatbotTester, {
      messages: [],
      onSend: () => {},
      bots: [{ id: 'b1' }, { id: 'b2' }],
      botPickerLabel: 'Pick a bot',
    })
    expect(markup).toContain('>Pick a bot</label>')
    expect(markup).not.toContain('Bot auswählen')
  })
})

describe('chatbot-tester composability', () => {
  it('renders children directly in ChatbotTester without legacy props', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <ChatbotTester className="custom-shell">
            <div data-custom="true">Composed body</div>
          </ChatbotTester>
        ),
        container,
      ),
    )
    expect(container.innerHTML).toContain('custom-shell')
    expect(container.innerHTML).toContain('Composed body')
    expect(container.innerHTML).not.toContain('<textarea')
  })

  it('renders children and merges className in ChatbotTesterInput and ChatbotTesterMessages', () => {
    const inputHost = document.createElement('div')
    document.body.appendChild(inputHost)
    disposers.push(
      render(
        () => (
          <ChatbotTesterInput
            value=""
            onChange={() => {}}
            onSend={() => {}}
            className="custom-input"
          >
            <span data-slot="extra">Attach</span>
          </ChatbotTesterInput>
        ),
        inputHost,
      ),
    )
    expect(inputHost.innerHTML).toContain('custom-input')
    expect(inputHost.innerHTML).toContain('Attach')

    const msgHost = document.createElement('div')
    document.body.appendChild(msgHost)
    disposers.push(
      render(
        () => (
          <ChatbotTesterMessages messages={[]} className="custom-messages">
            <div data-slot="msg">Custom row</div>
          </ChatbotTesterMessages>
        ),
        msgHost,
      ),
    )
    expect(msgHost.innerHTML).toContain('custom-messages')
    expect(msgHost.innerHTML).toContain('Custom row')
  })

  it('renders compound sub-components ChatbotTesterBotBar, ChatbotTesterEmptyState, and ChatbotTesterError', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    disposers.push(
      render(
        () => (
          <div>
            <ChatbotTesterBotBar className="bar-cls" dataMolId="bar-id">
              Pick a bot
            </ChatbotTesterBotBar>
            <ChatbotTesterEmptyState className="empty-cls" dataMolId="empty-id">
              Nothing yet
            </ChatbotTesterEmptyState>
            <ChatbotTesterError className="err-cls" dataMolId="err-id">
              Failed to connect
            </ChatbotTesterError>
          </div>
        ),
        host,
      ),
    )
    expect(host.innerHTML).toContain('bar-cls')
    expect(host.innerHTML).toContain('data-mol-id="bar-id"')
    expect(host.innerHTML).toContain('Pick a bot')
    expect(host.innerHTML).toContain('empty-cls')
    expect(host.innerHTML).toContain('data-mol-id="empty-id"')
    expect(host.innerHTML).toContain('Nothing yet')
    expect(host.innerHTML).toContain('role="alert"')
    expect(host.innerHTML).toContain('err-cls')
    expect(host.innerHTML).toContain('data-mol-id="err-id"')
    expect(host.innerHTML).toContain('Failed to connect')
  })
})
