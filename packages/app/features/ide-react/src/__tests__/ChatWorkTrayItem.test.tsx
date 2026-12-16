// @vitest-environment jsdom
/**
 * Composable `<ChatWorkTrayItem>` inside `<ChatPanel>` and standalone.
 *
 * @module
 */

import { render, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatConfig, ChatEventHandler, ChatProvider } from '@molecule/app-ai-chat'
import type { AuthClient, AuthState, UserProfile } from '@molecule/app-auth'
import type { HttpClient } from '@molecule/app-http'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { AuthProvider, HttpProvider, I18nProvider, ThemeProvider } from '@molecule/app-react'
import {
  ChatProvider as ChatContextProvider,
  resetChatStoresForTests,
} from '@molecule/app-react/chat'
import { lightTheme, type ThemeProvider as ThemeProviderType } from '@molecule/app-theme'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { ChatPanel } from '../components/ChatPanel.js'
import { ChatWorkTrayItem } from '../components/WorkCard.js'

function buildChatProvider(): ChatProvider {
  return {
    name: 'stub',
    sendMessage: async (
      _message: string,
      _config: ChatConfig,
      onEvent: ChatEventHandler,
    ): Promise<void> => {
      onEvent({ type: 'done' })
    },
    loadHistory: async () => [],
  } as unknown as ChatProvider
}

function buildHttpClient(): HttpClient {
  const reject = () => Promise.reject(new Error('unused in test'))
  return {
    get: vi.fn(reject),
    post: vi.fn(reject),
    put: vi.fn(reject),
    patch: vi.fn(reject),
    delete: vi.fn(reject),
  } as unknown as HttpClient
}

function buildAuthClient(): AuthClient<UserProfile> {
  const state: AuthState<UserProfile> = {
    initialized: true,
    authenticated: true,
    user: { id: 'u1', email: 'u1@example.com' },
    loading: false,
  }
  return {
    getState: () => state,
    subscribe: () => () => {},
    onAuthChange: () => () => {},
    getToken: () => 'tok',
    setToken: () => {},
    clearToken: () => {},
  } as unknown as AuthClient<UserProfile>
}

function buildThemeProvider(): ThemeProviderType {
  return {
    getTheme: () => lightTheme,
    getThemes: () => [lightTheme],
    setTheme: () => {},
    toggleMode: () => {},
    subscribe: () => () => {},
  }
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <I18nProvider provider={createSimpleI18nProvider('en')}>
      <ThemeProvider provider={buildThemeProvider()}>
        <HttpProvider client={buildHttpClient()}>
          <AuthProvider client={buildAuthClient()}>
            <ChatContextProvider provider={buildChatProvider()}>{children}</ChatContextProvider>
          </AuthProvider>
        </HttpProvider>
      </ThemeProvider>
    </I18nProvider>
  )
}

describe('ChatWorkTrayItem', () => {
  beforeEach(() => {
    setClassMap(classMap)
    setProvider(createSimpleI18nProvider('en'))
    setIconSet(new Proxy({}, { get: () => ({ paths: [] }) }) as never)
    resetChatStoresForTests()
  })

  it('renders inline with className outside a ChatPanel', () => {
    const { container } = render(
      <ChatWorkTrayItem className="custom-tray-chip">
        <button type="button">3 updates</button>
      </ChatWorkTrayItem>,
    )
    const item = container.querySelector('[data-mol-id="chat-work-tray-item"]')
    expect(item).not.toBeNull()
    expect(item?.classList.contains('custom-tray-chip')).toBe(true)
    expect(item?.textContent).toBe('3 updates')
  })

  it('opens WorkCard inside ChatPanel and portals children into the tray row', async () => {
    const { container, rerender } = render(
      <Providers>
        <ChatPanel projectId="proj-tray">
          <ChatWorkTrayItem className="updates-chip">
            <button type="button">4 updates</button>
          </ChatWorkTrayItem>
        </ChatPanel>
      </Providers>,
    )

    await waitFor(() => {
      const workCard = container.querySelector('[data-mol-id="work-card"]')
      expect(workCard).not.toBeNull()
      const item = workCard?.querySelector('[data-mol-id="chat-work-tray-item"]')
      expect(item).not.toBeNull()
      expect(item?.classList.contains('updates-chip')).toBe(true)
      expect(item?.textContent).toBe('4 updates')
    })

    // Unmounting the item hides the work tray again when no other work is active.
    rerender(
      <Providers>
        <ChatPanel projectId="proj-tray" />
      </Providers>,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
    })
  })
})
