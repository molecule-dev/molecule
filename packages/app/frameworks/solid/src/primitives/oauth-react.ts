/**
 * OAuth authentication, under React's hook name.
 *
 * Supports two initiation modes that share ONE callback path: `redirect` (the
 * full-page redirect, the default) and `loginViaPopup` (opens the provider in
 * a popup so the opener page never navigates; on completion the popup relays
 * the result to the opener via a STRICTLY-validated `postMessage` and closes
 * itself; the opener establishes the session in place).
 *
 * Unmounting does not cancel a flow that has started. A popup result or a
 * callback exchange that settles afterwards still establishes the session on
 * the shared auth client, because the user did sign in. `onSuccess` and
 * `onError` are not called after unmount: they belong to the unmounted view.
 *
 * @module
 */

import { type Accessor, createMemo, onCleanup, onMount } from 'solid-js'

import { t } from '@molecule/app-i18n'

import { useAuthClient } from './auth.js'
import { access, type MaybeAccessor } from './maybe-accessor.js'

/** What `onError` gets when the server gives no reason of its own. */
const oauthFailed = (): string =>
  t('solid.error.oauthFailed', undefined, { defaultValue: 'OAuth login failed' })

/** `window.open` name for the OAuth popup. */
const OAUTH_POPUP_WINDOW_NAME = 'molecule-oauth-popup'

/** Private `postMessage` type for the popup→opener result relay. */
const OAUTH_RESULT_MESSAGE_TYPE = 'molecule:oauth-result'

/** Hard cap on how long the opener waits for the popup before giving up. */
const OAUTH_POPUP_TIMEOUT_MS = 5 * 60 * 1000

/** Delay before a popup whose `window.close()` was ignored falls back to inline completion. */
const OAUTH_POPUP_CLOSE_FALLBACK_MS = 500

/** Non-httpOnly provider hint cookie set by `GET /users/oauth/:provider`. */
const OAUTH_PROVIDER_COOKIE = 'mol_oauth_provider'

/** Read the non-httpOnly provider hint cookie when `sessionStorage` was lost across redirect/tab swap. */
const readOAuthProviderCookie = (): string | null => {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') return null
  const match = document.cookie.match(/(?:^|;\s*)mol_oauth_provider=([^;]+)/)
  if (!match?.[1]) return null
  try {
    const decoded = decodeURIComponent(match[1]).trim()
    return /^[a-z0-9][a-z0-9_-]*$/i.test(decoded) ? decoded : null
  } catch (_error) {
    return null
  }
}

/** Expire the readable provider hint cookie client-side (the server also clears it). */
const clearOAuthProviderCookie = (): void => {
  if (typeof document === 'undefined') return
  try {
    const secure =
      typeof window !== 'undefined' && window.location?.protocol === 'https:' ? '; Secure' : ''
    if (secure) {
      document.cookie = `${OAUTH_PROVIDER_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`
    }
    document.cookie = `${OAUTH_PROVIDER_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
  } catch (_error) {
    /* cookie writes unavailable in sandboxed environments */
  }
}

/** Whether the readable session-presence hint cookie (`mol_auth=1`) is set. */
const hasAuthSessionHintCookie = (): boolean =>
  typeof document !== 'undefined' &&
  typeof document.cookie === 'string' &&
  /(?:^|;\s*)mol_auth=1(?:;|$)/.test(document.cookie)

/** Notify any waiting same-origin opener tab that a cookie session was established (no tokens). */
const broadcastOAuthSessionEstablished = (): void => {
  if (typeof BroadcastChannel !== 'function') return
  try {
    const channel = new BroadcastChannel(OAUTH_RESULT_MESSAGE_TYPE)
    channel.postMessage({ type: OAUTH_RESULT_MESSAGE_TYPE, ok: true })
    channel.close()
  } catch (_error) {
    /* best-effort — BroadcastChannel unavailable */
  }
}

/** Strip a Bearer/Token scheme prefix case-insensitively from an auth header. */
const extractAuthToken = (response: Response): string | null => {
  const authHeader =
    response.headers.get('authorization') || response.headers.get('set-authorization')
  if (!authHeader) return null
  const token = authHeader.replace(/^(?:Bearer|Token)\s+/i, '').trim()
  return token || null
}

/** Shape of the result the popup relays to the opener. */
interface OAuthRelayMessage {
  type: typeof OAUTH_RESULT_MESSAGE_TYPE
  ok: boolean
  token?: string | null
  user?: unknown
  error?: string
}

/** What {@link useOAuth} returns (the same names React returns). */
export interface UseOAuthReturn {
  /**
   * The configured provider names (React's `string[]`), read live: each read returns the
   * list the current config holds, so a read inside JSX or an effect follows a changed
   * config. Read it off the result (`oauth.providers`); a destructured copy keeps the
   * list of the moment it was taken, like a destructured Solid prop.
   */
  readonly providers: string[]
  getOAuthUrl: (provider: string) => string
  /** Full-page redirect to the provider (default). The opener page navigates away. */
  redirect: (provider: string) => void
  /**
   * Open the provider in a popup so the opener page does NOT navigate; falls
   * back to a full-page redirect when the popup is blocked.
   */
  loginViaPopup: (provider: string) => void
}

/** Configuration override for {@link useOAuth}. */
export interface UseOAuthConfig {
  /** Base URL for the API server (e.g. "https://api.example.com"). */
  baseURL?: string
  /** List of supported OAuth provider names (e.g. ["google", "github"]). */
  oauthProviders?: string[]
  /** Path prefix for OAuth routes (defaults to "/oauth"). */
  oauthEndpoint?: string
  /** Path for the OAuth login POST endpoint (defaults to "/users/log-in/oauth"). */
  loginEndpoint?: string
  /** Callback after successful OAuth login. */
  onSuccess?: () => void
  /** Callback on OAuth login failure. */
  onError?: (error: string) => void
  /** How the page leaves for the provider; defaults to a full-page navigation. */
  navigate?: (url: string) => void
}

/**
 * OAuth authentication helpers, under React's hook name: builds the provider
 * URLs, starts a login (full-page or popup), and automatically handles OAuth
 * callbacks by detecting `code` and `state` URL parameters and exchanging them
 * for a session — relaying to the opener when running inside a popup we
 * opened.
 *
 * @param config - Optional OAuth configuration override. May be an accessor:
 *   a changed `oauthProviders` list is what `providers` reads, and the rest
 *   of the config (URL parts, `navigate`, `onSuccess`, `onError`) is read at
 *   the moment an action or a settling flow uses it, on the same mount.
 * @returns providers, getOAuthUrl, redirect, and loginViaPopup.
 * @throws {Error} When no `MoleculeProvider` above configures `auth`.
 */
export function useOAuth(config?: MaybeAccessor<UseOAuthConfig>): UseOAuthReturn {
  const authClient = useAuthClient<unknown>()
  const readConfig = (): UseOAuthConfig | undefined => access(config)

  // Whether the component is mounted, read when a flow settles.
  let mounted = false
  let activeChannel: BroadcastChannel | null = null
  let relayFallbackTimer: ReturnType<typeof setTimeout> | null = null
  onMount(() => {
    mounted = true
  })
  onCleanup(() => {
    mounted = false
    if (relayFallbackTimer !== null) {
      clearTimeout(relayFallbackTimer)
      relayFallbackTimer = null
    }
    if (activeChannel) {
      try {
        activeChannel.close()
      } catch (_error) {
        // best-effort
      }
      activeChannel = null
    }
  })

  const providers: Accessor<string[]> = createMemo(() => readConfig()?.oauthProviders ?? [])

  const getOAuthUrl = (provider: string): string => {
    const current = readConfig()
    // Encode the provider as a single path segment so an untrusted value can
    // never inject a path/query/scheme into the opened URL.
    return `${current?.baseURL ?? ''}${current?.oauthEndpoint ?? '/oauth'}/${encodeURIComponent(provider)}`
  }

  /** Stash which provider initiated the flow so the callback knows it's ours. */
  const stashProvider = (provider: string): void => {
    try {
      sessionStorage.setItem('oauth_provider', provider)
    } catch (_error) {
      // SSR-safe — sessionStorage is unavailable in SSR/sandboxed environments.
    }
  }

  /**
   * Append the current page's PATH as `redirect_to` so the api's initiation
   * endpoint lands the callback back on THIS page. Path only (no origin/query):
   * the server validates it as a same-origin absolute path.
   */
  const withReturnPath = (url: string): string => {
    const path = typeof window !== 'undefined' ? window.location.pathname : ''
    if (!path || path === '/') return url
    return `${url}${url.includes('?') ? '&' : '?'}redirect_to=${encodeURIComponent(path)}`
  }

  /**
   * Establish the authenticated session from an exchange result: seed the
   * access token + user and let `initialize()` flip `authenticated`.
   */
  const establishSession = async (
    token: string | null | undefined,
    user: unknown,
  ): Promise<boolean> => {
    // Seed the token via the auth client's configured token storage adapter
    // (in-memory by default) — NOT localStorage directly.
    if (token) authClient.setAccessToken(token)
    if (user && typeof user === 'object') {
      authClient.setUser(user)
      await authClient.initialize()
      if (
        !token &&
        typeof authClient.setSession === 'function' &&
        typeof authClient.isAuthenticated === 'function' &&
        !authClient.isAuthenticated()
      ) {
        authClient.setSession({ accessToken: '', user })
      }
      return true
    }
    return false
  }

  /** Leaves the page for the provider: the `navigate` option, else a full-page navigation. */
  const leaveFor = (url: string): void => {
    const navigateOption = readConfig()?.navigate
    if (navigateOption) navigateOption(url)
    else window.location.href = url
  }

  const redirect = (provider: string): void => {
    stashProvider(provider)
    leaveFor(withReturnPath(getOAuthUrl(provider)))
  }

  // The currently-open OAuth popup, so a second click focuses it instead of
  // stacking a second flow.
  let activePopup: Window | null = null

  const loginViaPopup = (provider: string): void => {
    // A flow is already open — focus it rather than starting another.
    if (activePopup && !activePopup.closed) {
      try {
        activePopup.focus()
      } catch (_error) {
        // best-effort focus
      }
      return
    }
    stashProvider(provider)
    const url = withReturnPath(getOAuthUrl(provider))

    // A named popup; the popup needs `window.opener` to relay its result back.
    const features = 'popup=yes,width=520,height=680,menubar=no,toolbar=no,location=yes'
    const popup = window.open(url, OAUTH_POPUP_WINDOW_NAME, features)

    // Popup blocked (or unavailable) → fall back to a full-page redirect.
    if (!popup) {
      leaveFor(url)
      return
    }
    activePopup = popup

    let settled = false
    const hadAuthCookie = hasAuthSessionHintCookie()
    let closedTimer: ReturnType<typeof setInterval> | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let channel: BroadcastChannel | null = null

    const cleanup = (): void => {
      window.removeEventListener('message', onMessage)
      if (channel) {
        try {
          channel.close()
        } catch (_error) {
          // best-effort
        }
        if (activeChannel === channel) activeChannel = null
        channel = null
      }
      if (closedTimer !== null) clearInterval(closedTimer)
      if (timeoutTimer !== null) clearTimeout(timeoutTimer)
      if (activePopup === popup) activePopup = null
    }

    const recoverFromCookieSession = (): void => {
      const restore =
        typeof authClient.refresh === 'function'
          ? authClient.refresh().catch((_error) => {
              // Fall back to initialize() if refresh fails (e.g. no refresh endpoint).
              return authClient.initialize()
            })
          : authClient.initialize()
      void restore
        .then(() => {
          if (!mounted) return
          if (typeof authClient.isAuthenticated !== 'function' || authClient.isAuthenticated()) {
            readConfig()?.onSuccess?.()
          }
        })
        .catch((_error) => {
          // Best-effort — opener stays on current view if cookie restore failed.
        })
    }

    const onMessage = (event: MessageEvent): void => {
      // Accept the result ONLY from our own origin, ONLY from the exact popup
      // window we opened, and ONLY when it carries our private type.
      if (event.origin !== window.location.origin) return
      if (event.source !== popup) return
      const data = event.data as OAuthRelayMessage | null
      if (!data || typeof data !== 'object' || data.type !== OAUTH_RESULT_MESSAGE_TYPE) return
      if (settled) return
      settled = true
      cleanup()
      try {
        popup.close()
      } catch (_error) {
        // already closed — nothing to do
      }
      if (data.ok) {
        void establishSession(data.token, data.user).then((ok) => {
          if (!mounted) return
          if (ok) readConfig()?.onSuccess?.()
          else readConfig()?.onError?.(oauthFailed())
        })
      } else if (mounted) {
        readConfig()?.onError?.(typeof data.error === 'string' ? data.error : oauthFailed())
      }
    }

    window.addEventListener('message', onMessage)

    if (typeof BroadcastChannel === 'function') {
      try {
        channel = new BroadcastChannel(OAUTH_RESULT_MESSAGE_TYPE)
        activeChannel = channel
        channel.onmessage = (event: MessageEvent): void => {
          const data = event.data as { type?: unknown; ok?: unknown } | null
          if (!data || data.type !== OAUTH_RESULT_MESSAGE_TYPE || data.ok !== true) return
          if (settled || !mounted) return
          settled = true
          cleanup()
          try {
            popup.close()
          } catch (_error) {
            // best-effort
          }
          recoverFromCookieSession()
        }
      } catch (_error) {
        channel = null
      }
    }

    // The user closed the popup without completing — silently stop waiting.
    closedTimer = setInterval(() => {
      if (popup.closed && !settled) {
        settled = true
        cleanup()
        if (!hadAuthCookie && hasAuthSessionHintCookie()) {
          recoverFromCookieSession()
        }
      }
    }, 500)

    // Hard safety timeout so a wedged popup never leaks a listener forever.
    timeoutTimer = setTimeout(() => {
      if (!settled) {
        settled = true
        cleanup()
        try {
          popup.close()
        } catch (_error) {
          // best-effort
        }
      }
    }, OAUTH_POPUP_TIMEOUT_MS)
  }

  // Handle OAuth callback — detect code + state in URL params. React runs this
  // in its mount effect; `onMount` is Solid's equivalent, so the exchange never
  // starts while the component is still rendering.
  onMount(() => {
    const params = new URLSearchParams(window.location.search)
    const code = params.get('code')
    const state = params.get('state')

    if (code) {
      // Retrieve the provider that initiated the flow: prefer sessionStorage,
      // falling back to the readable `mol_oauth_provider` cookie set by the API.
      let provider: string | null = null
      try {
        provider = sessionStorage.getItem('oauth_provider')
      } catch (_error) {
        // SSR-safe — sessionStorage is unavailable in SSR/sandboxed environments.
      }
      if (!provider) {
        provider = readOAuthProviderCookie()
      }

      if (provider) {
        // Are we the OAuth popup we opened? Relay the result to the opener
        // instead of establishing the session in this (about-to-close) window.
        const inPopup =
          typeof window !== 'undefined' &&
          !!window.opener &&
          window.name === OAUTH_POPUP_WINDOW_NAME

        // Clean up URL (remove code/state params), sessionStorage, and provider hint cookie.
        const cleanUrl = new URL(window.location.href)
        cleanUrl.searchParams.delete('code')
        cleanUrl.searchParams.delete('state')
        window.history.replaceState({}, '', cleanUrl.toString())
        try {
          sessionStorage.removeItem('oauth_provider')
        } catch (_error) {
          // SSR-safe — sessionStorage is unavailable in SSR/sandboxed environments.
        }
        clearOAuthProviderCookie()

        /** Relay a result to the opener (popup path) — origin-pinned, never `'*'`. */
        const relayToOpener = (message: OAuthRelayMessage): void => {
          try {
            window.opener?.postMessage(message, window.location.origin)
          } catch (_error) {
            // opener gone / cross-origin — the opener's close-poll will recover.
          }
          try {
            window.close()
          } catch (_error) {
            // best-effort
          }
          if (relayFallbackTimer !== null) clearTimeout(relayFallbackTimer)
          relayFallbackTimer = setTimeout(() => {
            relayFallbackTimer = null
            if (window.closed || !mounted) return
            if (message.ok) {
              void establishSession(message.token, message.user).then((ok) => {
                if (!mounted) return
                if (ok) readConfig()?.onSuccess?.()
                else readConfig()?.onError?.(oauthFailed())
              })
            } else {
              readConfig()?.onError?.(
                typeof message.error === 'string' ? message.error : oauthFailed(),
              )
            }
          }, OAUTH_POPUP_CLOSE_FALLBACK_MS)
        }

        // Exchange code for session.
        const exchangeCode = async (): Promise<void> => {
          try {
            const current = readConfig()
            const response = (await fetch(
              `${current?.baseURL ?? ''}${current?.loginEndpoint ?? '/users/log-in/oauth'}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include', // Send cookies (oauth_state) for state validation
                body: JSON.stringify({
                  server: provider,
                  code,
                  state: state || undefined,
                  redirect_uri: window.location.origin,
                }),
              },
            )) as Response

            if (!response.ok) {
              // A body that is not JSON: report the generic failure.
              const data = await response
                .json()
                .catch((_error: unknown) => ({ error: oauthFailed() }))
              const error = (data as { error?: string }).error || oauthFailed()
              if (inPopup) {
                relayToOpener({ type: OAUTH_RESULT_MESSAGE_TYPE, ok: false, error })
                return
              }
              if (mounted) readConfig()?.onError?.(error)
              return
            }

            // A body that is not JSON carries no user; the token comes from the header.
            const data: unknown = await response.json().catch((_error: unknown) => null)
            const token = extractAuthToken(response)

            // The authenticated user is `props` (molecule resource convention)
            // or `user` (generic AuthResult).
            const user =
              data && typeof data === 'object'
                ? ((data as { props?: unknown }).props ?? (data as { user?: unknown }).user ?? null)
                : null

            if (inPopup) {
              // Relay to the opener — it (same origin) establishes the session.
              relayToOpener({ type: OAUTH_RESULT_MESSAGE_TYPE, ok: true, token, user })
              return
            }

            // Full-page callback: establish the session here, notify any opener tab
            // whose `window.opener` was severed across cross-site navigation, then fire onSuccess.
            const ok = await establishSession(token, user)
            if (ok) broadcastOAuthSessionEstablished()
            if (!mounted) return
            if (ok) readConfig()?.onSuccess?.()
            else readConfig()?.onError?.(oauthFailed())
          } catch (err) {
            const error = err instanceof Error ? err.message : oauthFailed()
            if (inPopup) {
              relayToOpener({ type: OAUTH_RESULT_MESSAGE_TYPE, ok: false, error })
              return
            }
            if (mounted) readConfig()?.onError?.(error)
          }
        }

        void exchangeCode()
      }
    }
  })

  return {
    get providers() {
      return providers()
    },
    getOAuthUrl,
    redirect,
    loginViaPopup,
  }
}
