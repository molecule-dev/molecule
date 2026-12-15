import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// `getClassMap()` → a Proxy: every access yields its key as a token — callable
// for method-style props (`cm.stack(4)`) and also usable bare (`cm.shrink0`).
// `cn(...)` joins tokens, calling any function-valued args first.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// `t(key, values, opts)` echoes the supplied `defaultValue` with `{{name}}`
// placeholders filled from `values` — the real providers interpolate the
// fallback too — and stays a spy, so a test can read the options a component
// passed.
const { t } = vi.hoisted(() => ({
  t: vi.fn((key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
    const text = opts?.defaultValue ?? key
    return text.replace(/\{\{(\w+)\}\}/g, (whole, field: string) =>
      values && field in values ? String(values[field]) : whole,
    )
  }),
}))
vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Avatar: ({ src, name }: { src?: string; name?: string }) =>
    createElement('img', { 'data-avatar': src ?? '', 'data-avatar-name': name ?? '' }),
  Button: ({ children, disabled }: { children?: ReactNode; disabled?: boolean }) =>
    createElement('button', { 'data-button': '', disabled }, children),
  Textarea: ({ placeholder, disabled }: { placeholder?: string; disabled?: boolean }) =>
    createElement('textarea', { 'data-textarea': '', placeholder, disabled }),
}))

const { MessageAttachments } = await import('../MessageAttachments.js')
const { MessageBubble } = await import('../MessageBubble.js')
const { MessageComposer } = await import('../MessageComposer.js')
const { MessageList } = await import('../MessageList.js')
const { MessageMeta } = await import('../MessageMeta.js')
const { MessageReactions } = await import('../MessageReactions.js')
const { ThreadIndicator } = await import('../ThreadIndicator.js')
import type { MessageData } from '../types.js'

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const msg = (id: string, over: Partial<MessageData> = {}): MessageData => ({
  id,
  author: { id: `u-${id}`, name: `name-${id}` },
  body: `body-${id}`,
  timestamp: `ts-${id}`,
  ...over,
})

describe('MessageMeta', () => {
  it('renders the author and timestamp', () => {
    const markup = html(createElement(MessageMeta, { author: 'Alice', timestamp: '10:30' }))
    expect(markup).toContain('Alice')
    expect(markup).toContain('10:30')
  })

  it('forwards className', () => {
    const markup = html(
      createElement(MessageMeta, { author: 'A', timestamp: 't', className: 'meta-cls' }),
    )
    expect(markup).toContain('meta-cls')
  })

  it('renders children', () => {
    const markup = html(
      createElement(
        MessageMeta,
        { className: 'meta-custom' },
        createElement('span', { 'data-child': '' }, 'Edited'),
      ),
    )
    expect(markup).toContain('meta-custom')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Edited')
  })
})

describe('MessageAttachments', () => {
  const att = (id: string, over = {}): { id: string; name: string } => ({
    id,
    name: `file-${id}`,
    ...over,
  })

  it('renders every attachment name', () => {
    const markup = html(createElement(MessageAttachments, { attachments: [att('a'), att('b')] }))
    expect(markup).toContain('file-a')
    expect(markup).toContain('file-b')
  })

  it('renders the size label when present and omits it otherwise', () => {
    const withSize = html(
      createElement(MessageAttachments, { attachments: [att('a', { size: '2.3 MB' })] }),
    )
    expect(withSize).toContain('2.3 MB')
    const without = html(createElement(MessageAttachments, { attachments: [att('a')] }))
    expect(without).not.toContain('MB')
  })

  it('renders the icon and action slots', () => {
    const markup = html(
      createElement(MessageAttachments, {
        attachments: [
          att('a', {
            icon: createElement('i', { 'data-icon': '' }),
            action: createElement('button', { 'data-action': '' }),
          }),
        ],
      }),
    )
    expect(markup).toContain('data-icon=""')
    expect(markup).toContain('data-action=""')
  })

  it('forwards className', () => {
    const markup = html(
      createElement(MessageAttachments, { attachments: [], className: 'att-cls' }),
    )
    expect(markup).toContain('att-cls')
  })

  it('renders children', () => {
    const markup = html(
      createElement(
        MessageAttachments,
        { className: 'att-custom' },
        createElement('div', { 'data-child': '' }, 'Custom attachment'),
      ),
    )
    expect(markup).toContain('att-custom')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Custom attachment')
  })
})

describe('MessageReactions', () => {
  it('renders every reaction emoji and count', () => {
    const markup = html(
      createElement(MessageReactions, {
        reactions: [
          { emoji: '👍', count: 3 },
          { emoji: '🎉', count: 1 },
        ],
      }),
    )
    expect(markup).toContain('👍')
    expect(markup).toContain('3')
    expect(markup).toContain('🎉')
  })

  it('sets aria-pressed on chips the current user reacted to', () => {
    const markup = html(
      createElement(MessageReactions, {
        reactions: [{ emoji: '👍', count: 1, reactedByMe: true }],
      }),
    )
    expect(markup).toContain('aria-pressed="true"')
  })

  it('renders the "+" add button only when onAdd is supplied', () => {
    const withAdd = html(createElement(MessageReactions, { reactions: [], onAdd: () => {} }))
    expect(withAdd).toContain('+')
    const without = html(createElement(MessageReactions, { reactions: [] }))
    expect(without).not.toContain('+')
  })

  it('forwards className', () => {
    const markup = html(createElement(MessageReactions, { reactions: [], className: 'rx-cls' }))
    expect(markup).toContain('rx-cls')
  })

  it('renders children', () => {
    const markup = html(
      createElement(
        MessageReactions,
        { className: 'rx-custom' },
        createElement('span', { 'data-child': '' }, 'Custom chip'),
      ),
    )
    expect(markup).toContain('rx-custom')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Custom chip')
  })
})

describe('ThreadIndicator', () => {
  it('renders the interpolated count fallback for replyCount 1 (the loaded bond picks "1 reply" via thread.replies_one)', () => {
    const markup = html(createElement(ThreadIndicator, { replyCount: 1 }))
    expect(markup).toContain('1 replies')
    expect(markup).not.toContain('{{count}}')
  })

  it('renders the plural "N replies" label for replyCount > 1', () => {
    const markup = html(createElement(ThreadIndicator, { replyCount: 4 }))
    expect(markup).toContain('4 replies')
  })

  it('passes replyCount as the plural count, so the locale bond picks thread.replies_one/_other', () => {
    // The i18n core resolves `key_<form>` only from `options.count`, not from the
    // interpolation values.
    html(createElement(ThreadIndicator, { replyCount: 3 }))
    expect(t).toHaveBeenCalledWith(
      'thread.replies',
      { count: 3 },
      expect.objectContaining({ count: 3 }),
    )
  })

  it('renders lastReplyAt when present and omits it otherwise', () => {
    const withTime = html(
      createElement(ThreadIndicator, { replyCount: 2, lastReplyAt: 'last Monday' }),
    )
    expect(withTime).toContain('last Monday')
    const without = html(createElement(ThreadIndicator, { replyCount: 2 }))
    expect(without).not.toContain('·')
  })

  it('forwards className', () => {
    const markup = html(createElement(ThreadIndicator, { replyCount: 1, className: 'thr-cls' }))
    expect(markup).toContain('thr-cls')
  })

  it('renders children', () => {
    const markup = html(
      createElement(
        ThreadIndicator,
        { replyCount: 2, className: 'thr-custom' },
        createElement('span', { 'data-child': '' }, 'Unread'),
      ),
    )
    expect(markup).toContain('thr-custom')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Unread')
  })
})

describe('MessageBubble', () => {
  it('renders the author name and body', () => {
    const markup = html(createElement(MessageBubble, { message: msg('a') }))
    expect(markup).toContain('name-a')
    expect(markup).toContain('body-a')
  })

  it('renders the meta row by default and hides it when showMeta is false', () => {
    const shown = html(createElement(MessageBubble, { message: msg('a') }))
    expect(shown).toContain('ts-a')
    const hidden = html(createElement(MessageBubble, { message: msg('a'), showMeta: false }))
    expect(hidden).not.toContain('ts-a')
  })

  it('renders the author Avatar', () => {
    const markup = html(createElement(MessageBubble, { message: msg('a') }))
    expect(markup).toContain('data-avatar-name="name-a"')
  })

  it('renders attachments, reactions, and thread nodes when present on the message', () => {
    const markup = html(
      createElement(MessageBubble, {
        message: msg('a', {
          attachments: createElement('div', { 'data-att': '' }),
          reactions: createElement('div', { 'data-rx': '' }),
          thread: createElement('div', { 'data-thr': '' }),
        }),
      }),
    )
    expect(markup).toContain('data-att=""')
    expect(markup).toContain('data-rx=""')
    expect(markup).toContain('data-thr=""')
  })

  it('forwards className', () => {
    const markup = html(createElement(MessageBubble, { message: msg('a'), className: 'bub-cls' }))
    expect(markup).toContain('bub-cls')
  })

  it('renders children', () => {
    const markup = html(
      createElement(
        MessageBubble,
        { message: msg('a'), className: 'bub-custom' },
        createElement('div', { 'data-child': '' }, 'Extra bubble'),
      ),
    )
    expect(markup).toContain('bub-custom')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Extra bubble')

    const composed = html(
      createElement(MessageBubble, { isSelf: true }, createElement('p', null, 'Composed bubble')),
    )
    expect(composed).toContain('Composed bubble')
  })
})

describe('MessageList', () => {
  it('renders one bubble per message', () => {
    const markup = html(createElement(MessageList, { messages: [msg('a'), msg('b'), msg('c')] }))
    expect(markup).toContain('body-a')
    expect(markup).toContain('body-b')
    expect(markup).toContain('body-c')
  })

  it('renders the emptyState when messages is empty and emptyState is given', () => {
    const markup = html(
      createElement(MessageList, {
        messages: [],
        emptyState: createElement('p', { 'data-empty': '' }, 'No messages'),
      }),
    )
    expect(markup).toContain('data-empty=""')
    expect(markup).toContain('No messages')
  })

  it('renders an empty wrapper when messages is empty and no emptyState is given', () => {
    const markup = html(createElement(MessageList, { messages: [] }))
    expect(markup).not.toContain('body-')
  })

  it('invokes renderDateSeparator with each message and its index', () => {
    const seen: Array<[string, number]> = []
    const markup = html(
      createElement(MessageList, {
        messages: [msg('a'), msg('b')],
        renderDateSeparator: (m, i) => {
          seen.push([m.id, i])
          return createElement('hr', { 'data-sep': m.id })
        },
      }),
    )
    expect(seen).toEqual([
      ['a', 0],
      ['b', 1],
    ])
    expect(markup).toContain('data-sep="a"')
    expect(markup).toContain('data-sep="b"')
  })

  it('forwards className', () => {
    const markup = html(createElement(MessageList, { messages: [msg('a')], className: 'list-cls' }))
    expect(markup).toContain('list-cls')
  })

  it('renders children', () => {
    const markup = html(
      createElement(
        MessageList,
        { className: 'list-custom' },
        createElement('div', { 'data-child': '' }, 'Typing indicator'),
      ),
    )
    expect(markup).toContain('list-custom')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Typing indicator')
  })
})

describe('MessageComposer', () => {
  it('renders the default placeholder', () => {
    const markup = html(createElement(MessageComposer, { onSubmit: () => {} }))
    expect(markup).toContain('Write a message')
  })

  it('renders a custom placeholder over the default', () => {
    const markup = html(
      createElement(MessageComposer, { onSubmit: () => {}, placeholder: 'Reply here' }),
    )
    expect(markup).toContain('Reply here')
    expect(markup).not.toContain('Write a message')
  })

  it('renders the Send button disabled while the input is empty', () => {
    const markup = html(createElement(MessageComposer, { onSubmit: () => {} }))
    expect(markup).toContain('Send')
    expect(markup).toMatch(/<button[^>]*disabled/)
  })

  it('renders the leading and trailing slots', () => {
    const markup = html(
      createElement(MessageComposer, {
        onSubmit: () => {},
        leading: createElement('span', { 'data-lead': '' }),
        trailing: createElement('span', { 'data-trail': '' }),
      }),
    )
    expect(markup).toContain('data-lead=""')
    expect(markup).toContain('data-trail=""')
  })

  it('disables the textarea when disabled is set', () => {
    const markup = html(createElement(MessageComposer, { onSubmit: () => {}, disabled: true }))
    expect(markup).toMatch(/<textarea[^>]*disabled/)
  })

  it('forwards className', () => {
    const markup = html(
      createElement(MessageComposer, { onSubmit: () => {}, className: 'comp-cls' }),
    )
    expect(markup).toContain('comp-cls')
  })

  it('renders children', () => {
    const markup = html(
      createElement(
        MessageComposer,
        { onSubmit: () => {}, className: 'comp-custom' },
        createElement('span', { 'data-child': '' }, 'Voice'),
      ),
    )
    expect(markup).toContain('comp-custom')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Voice')
  })
})
