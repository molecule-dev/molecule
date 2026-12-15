/**
 * Keyboard-accessibility tests for `<MessagePreview>`. Renders into a real DOM
 * (jsdom) so we can focus the row and fire Enter/Space and assert the click
 * handler runs — proving the clickable row behaves like a native button.
 *
 * @module
 */

// @vitest-environment jsdom

import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
        // Styling methods stay callable (the components call cm.flex(…)); a
        // plain token is read as a property (Angular binds
        // [class]="cm().messagePreviewAvatarWrap"), so it must be a string.
        const token = String(prop)
        return ['cn', 'flex', 'sp', 'w', 'h', 'minW', 'fontWeight', 'textSize'].includes(token)
          ? (..._args: unknown[]) => token
          : token
      },
    }
    return new Proxy({}, handler)
  },
}))
vi.mock('@molecule/app-react/link', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({ children }: { children: unknown }) => children,
}))

const {
  MessagePreview,
  MessagePreviewAvatar,
  MessagePreviewBody,
  MessagePreviewHeader,
  MessagePreviewName,
  MessagePreviewText,
  MessagePreviewTimestamp,
} = await import('../MessagePreview.js')

afterEach(cleanup)

describe('MessagePreview keyboard accessibility', () => {
  it('renders a focusable button-role element and fires onClick on Enter', () => {
    const onClick = vi.fn()
    const { getByRole } = render(
      createElement(MessagePreview, {
        name: 'Maya Patel',
        preview: 'Thanks!',
        timestamp: '2m',
        onClick,
      }),
    )
    const row = getByRole('button')
    expect(row.getAttribute('tabindex')).toBe('0')
    row.focus()
    expect(document.activeElement).toBe(row)
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('fires onClick on Space', () => {
    const onClick = vi.fn()
    const { getByRole } = render(
      createElement(MessagePreview, {
        name: 'Maya Patel',
        preview: 'Thanks!',
        timestamp: '2m',
        onClick,
      }),
    )
    fireEvent.keyDown(getByRole('button'), { key: ' ' })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('ignores other keys', () => {
    const onClick = vi.fn()
    const { getByRole } = render(
      createElement(MessagePreview, {
        name: 'Maya Patel',
        preview: 'Thanks!',
        timestamp: '2m',
        onClick,
      }),
    )
    const row = getByRole('button')
    fireEvent.keyDown(row, { key: 'a' })
    fireEvent.keyDown(row, { key: 'Tab' })
    expect(onClick).not.toHaveBeenCalled()
  })

  it('is not keyboard-interactive (no button role) when no onClick is given', () => {
    const { queryByRole } = render(
      createElement(MessagePreview, { name: 'Maya Patel', preview: 'Thanks!', timestamp: '2m' }),
    )
    expect(queryByRole('button')).toBeNull()
  })

  it('renders compound children directly inside the row without legacy wrappers', () => {
    const { container } = render(
      createElement(
        MessagePreview,
        { className: 'custom-row' },
        createElement(MessagePreviewAvatar, { dataMolId: 'mp-avatar' }, 'MP'),
        createElement(
          MessagePreviewBody,
          { className: 'custom-body', dataMolId: 'mp-body' },
          createElement(
            MessagePreviewHeader,
            null,
            createElement(MessagePreviewName, null, 'Maya Patel'),
            createElement(MessagePreviewTimestamp, null, '2m'),
          ),
          createElement(MessagePreviewText, null, 'Thanks!'),
        ),
      ),
    )
    expect(container.innerHTML).toContain('custom-row')
    expect(container.innerHTML).toContain('custom-body')
    expect(container.innerHTML).toContain('data-mol-id="mp-avatar"')
    expect(container.innerHTML).toContain('data-mol-id="mp-body"')
    expect(container.innerHTML).toContain('Maya Patel')
    expect(container.innerHTML).toContain('Thanks!')
    expect(container.querySelectorAll('.messagePreviewAvatar').length).toBe(0)
  })

  it('appends children after legacy message preview content', () => {
    const { container } = render(
      createElement(
        MessagePreview,
        { name: 'Maya Patel', preview: 'Thanks!', timestamp: '2m' },
        createElement('em', null, 'Pinned'),
      ),
    )
    expect(container.innerHTML).toMatch(/Maya Patel[\s\S]*Thanks![\s\S]*<em>Pinned<\/em>/)
  })
})
