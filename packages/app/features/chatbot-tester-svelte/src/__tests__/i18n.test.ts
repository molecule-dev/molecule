// @vitest-environment jsdom
/**
 * The sandbox's own text goes through i18n — the Svelte port of
 * `@molecule/app-chatbot-tester-react/src/__tests__/i18n.test.ts`: the same
 * test names and the same assertions. The composer placeholder, the send
 * label and the bot picker's label each render the bonded provider's value
 * for their `chatbotTester.*` key by default, and an explicit prop still
 * overrides the translation.
 *
 * @module
 */

import { type Component, flushSync, mount, unmount } from 'svelte'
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

import ChatbotTester from '../ChatbotTester.svelte'
import ChatbotTesterBotBar from '../ChatbotTesterBotBar.svelte'
import ChatbotTesterEmptyState from '../ChatbotTesterEmptyState.svelte'
import ChatbotTesterError from '../ChatbotTesterError.svelte'
import ChatbotTesterInput from '../ChatbotTesterInput.svelte'
import ChatbotTesterMessages from '../ChatbotTesterMessages.svelte'

/** The marker translations the bonded provider carries for the three keys. */
const MARKERS = {
  'chatbotTester.placeholder.message': 'Nachricht eingeben',
  'chatbotTester.label.send': 'Abschicken',
  'chatbotTester.label.testBot': 'Bot auswählen',
} as const

const instances: Array<ReturnType<typeof mount>> = []

afterEach(async () => {
  for (const instance of instances.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
  // Reset the global i18n singleton to a clean English provider so a bonded
  // override registered in one test can't bleed into the next.
  setProvider(createSimpleI18nProvider('en'))
})

/**
 * Mounts a component and returns the element it rendered into.
 *
 * @param component - The component under test.
 * @param props - Its props.
 * @returns The mount target (its children are the rendered markup).
 */
function render<Props extends Record<string, unknown>, Exports extends Record<string, unknown>>(
  component: Component<Props, Exports>,
  props: Props,
): HTMLElement {
  const target = document.createElement('div')
  document.body.appendChild(target)
  instances.push(mount(component, { target, props }))
  flushSync()
  return target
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
    const markup = render(ChatbotTesterInput, {
      value: '',
      onChange: () => {},
      onSend: () => {},
    }).innerHTML
    expect(markup).toContain(`placeholder="${MARKERS['chatbotTester.placeholder.message']}"`)
    expect(markup).not.toContain('Type a message…')
  })

  it('takes the send label through i18n by default', () => {
    bondMarkers()
    const markup = render(ChatbotTesterInput, {
      value: '',
      onChange: () => {},
      onSend: () => {},
    }).innerHTML
    expect(markup).toContain(`>${MARKERS['chatbotTester.label.send']}</button>`)
    expect(markup).not.toContain('>Send</button>')
  })

  it('keeps the caller’s placeholder and send label', () => {
    bondMarkers()
    const markup = render(ChatbotTesterInput, {
      value: '',
      onChange: () => {},
      onSend: () => {},
      placeholder: 'Ask away',
      sendLabel: 'Go',
    }).innerHTML
    expect(markup).toContain('placeholder="Ask away"')
    expect(markup).toContain('>Go</button>')
    expect(markup).not.toContain('Nachricht eingeben')
    expect(markup).not.toContain('Abschicken')
  })
})

describe('ChatbotTester text', () => {
  it('takes the bot picker label through i18n by default', () => {
    bondMarkers()
    const target = render(ChatbotTester, {
      messages: [],
      onSend: () => {},
      bots: [{ id: 'b1' }, { id: 'b2' }],
    })
    // The label's if-boundary comments sit between its text and `</label>`,
    // so the text is read off the element rather than the markup string.
    expect(target.querySelector('label')?.textContent).toBe(MARKERS['chatbotTester.label.testBot'])
    expect(target.innerHTML).not.toContain('Test bot')
  })

  it('keeps the caller’s bot picker label', () => {
    bondMarkers()
    const target = render(ChatbotTester, {
      messages: [],
      onSend: () => {},
      bots: [{ id: 'b1' }, { id: 'b2' }],
      botPickerLabel: 'Pick a bot',
    })
    expect(target.querySelector('label')?.textContent).toBe('Pick a bot')
    expect(target.innerHTML).not.toContain('Bot auswählen')
  })
})

describe('chatbot-tester composability', () => {
  it('renders children directly in ChatbotTester without legacy props', () => {
    const target = render(ChatbotTester, {
      className: 'custom-shell',
      children: 'Composed body',
    })
    expect(target.innerHTML).toContain('custom-shell')
    expect(target.innerHTML).toContain('Composed body')
    expect(target.innerHTML).not.toContain('<textarea')
  })

  it('renders children and merges className in ChatbotTesterInput and ChatbotTesterMessages', () => {
    const inputTarget = render(ChatbotTesterInput, {
      value: '',
      onChange: () => {},
      onSend: () => {},
      className: 'custom-input',
      children: 'Attach',
    })
    expect(inputTarget.innerHTML).toContain('custom-input')
    expect(inputTarget.innerHTML).toContain('Attach')

    const msgTarget = render(ChatbotTesterMessages, {
      messages: [],
      className: 'custom-messages',
      children: 'Custom row',
    })
    expect(msgTarget.innerHTML).toContain('custom-messages')
    expect(msgTarget.innerHTML).toContain('Custom row')
  })

  it('renders compound sub-components ChatbotTesterBotBar, ChatbotTesterEmptyState, and ChatbotTesterError', () => {
    const barTarget = render(ChatbotTesterBotBar, {
      className: 'bar-cls',
      dataMolId: 'bar-id',
      children: 'Pick a bot',
    })
    expect(barTarget.innerHTML).toContain('bar-cls')
    expect(barTarget.innerHTML).toContain('data-mol-id="bar-id"')
    expect(barTarget.innerHTML).toContain('Pick a bot')

    const emptyTarget = render(ChatbotTesterEmptyState, {
      className: 'empty-cls',
      dataMolId: 'empty-id',
      children: 'Nothing yet',
    })
    expect(emptyTarget.innerHTML).toContain('empty-cls')
    expect(emptyTarget.innerHTML).toContain('data-mol-id="empty-id"')
    expect(emptyTarget.innerHTML).toContain('Nothing yet')

    const errorTarget = render(ChatbotTesterError, {
      className: 'err-cls',
      dataMolId: 'err-id',
      children: 'Failed to connect',
    })
    expect(errorTarget.innerHTML).toContain('role="alert"')
    expect(errorTarget.innerHTML).toContain('err-cls')
    expect(errorTarget.innerHTML).toContain('data-mol-id="err-id"')
    expect(errorTarget.innerHTML).toContain('Failed to connect')
  })
})
