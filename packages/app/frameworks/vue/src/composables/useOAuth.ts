/**
 * Vue composable for OAuth authentication.
 *
 * Supports two initiation modes that share ONE callback path:
 *   - {@link UseOAuthReturn.redirect} — full-page redirect (the default; unchanged).
 *   - {@link UseOAuthReturn.loginViaPopup} — opens the provider in a popup so the
 *     opener page never navigates (used by in-app auth modals). On completion the
 *     popup relays the result to the opener via a STRICTLY-validated `postMessage`
 *     and closes itself; the opener establishes the session in place.
 *
 * Security model for the popup relay (see inline notes at each gate):
 *   - The popup posts ONLY to its own origin (`targetOrigin = location.origin`),
 *     never `'*'`, so the bearer token can never be delivered to another origin.
 *   - The opener accepts a result ONLY when ALL hold: `event.origin === location.origin`,
 *     `event.source === thePopupWindowWeOpened`, and `event.data.type` matches our
 *     private message type. Anything else is ignored — a forged cross-origin (or
 *     wrong-window) message cannot inject a session.
 *   - The popup-relay path is gated on `window.name === OAUTH_POPUP_WINDOW_NAME`
 *     AND `window.opener`, so an ordinary full-page callback is completely
 *     unaffected (it still establishes the session inline as before).
 *   - The opener tears down its listener + timers on result, on user-close, and on
 *     a hard timeout, so no stale handler lingers.
 *
 * Unmounting does not cancel a flow that has started. A popup result or a
 * callback exchange that settles afterwards still establishes the session on
 * the shared auth client, because the user did sign in. `onSuccess` and
 * `onError` are not called after unmount: they belong to the unmounted view.
 *
 * @module
 */

import {
  computed,
  type ComputedRef,
  getCurrentInstance,
  getCurrentScope,
  inject,
  type MaybeRefOrGetter,
  onMounted,
  onScopeDispose,
  toValue,
} from 'vue'

import { t } from '@molecule/app-i18n'

import { AuthKey } from '../injection-keys.js'

/** What `onError` gets when the server gives no reason of its own. */
const oauthFailed = (): string =>
  t('vue.error.oauthFailed', undefined, { defaultValue: 'OAuth login failed' })

/**
 * `window.open` name for the OAuth popup. The callback page relays its result to
 * the opener ONLY when its own `window.name` equals this AND `window.opener`
 * exists — so a normal (full-page) callback never takes the relay path.
 */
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
  /** Private discriminator — the opener ignores any message without this exact type. */
  type: typeof OAUTH_RESULT_MESSAGE_TYPE
  /** Whether the exchange succeeded. */
  ok: boolean
  /** Bearer token from the exchange (relayed same-origin only), when `ok`. */
  token?: string | null
  /** The authenticated user, when `ok`. */
  user?: unknown
  /** Failure message, when not `ok`. */
  error?: string
}

/**
 * The auth-client surface {@link useOAuth} needs to establish a session after
 * the callback exchange: seed the token, seed the user, then let the client's
 * own `initialize()` flip `authenticated`. A full `AuthClient` satisfies it.
 */
export interface OAuthSessionClient {
  /** Stores the exchanged bearer token. */
  setAccessToken(token: string): void
  /** Stores the exchanged user. */
  setUser(user: unknown): void
  /** Settles the client's session state after the seeds above. */
  initialize(): Promise<void>
  /** Adopts a session directly (used for cookie-only OAuth responses). */
  setSession?(session: { accessToken: string; user: unknown }): void
  /** Refreshes the session from the server (used for cross-tab cookie recovery). */
  refresh?(): Promise<unknown>
  /** Checks whether the client is currently authenticated. */
  isAuthenticated?(): boolean
}

/**
 * OAuth configuration options. {@link UseOAuthConfig} is the same type under the name
 * every framework binding uses.
 */
export interface UseOAuthOptions {
  /** Base URL for the API server (e.g. `https://api.example.com`). */
  baseURL?: string
  /** List of supported OAuth provider names (e.g. `['google', 'github']`). */
  oauthProviders?: string[]
  /** Path prefix for OAuth initiation routes. Defaults to `/oauth`. */
  oauthEndpoint?: string
  /** Path for the OAuth login POST endpoint. Defaults to `/users/log-in/oauth`. */
  loginEndpoint?: string
  /** Callback fired after a successful OAuth login. */
  onSuccess?: () => void
  /** Callback fired with an error message when the OAuth login fails. */
  onError?: (error: string) => void
  /**
   * How the page leaves for the provider: {@link UseOAuthReturn.redirect} and the
   * blocked-popup fallback call it with the provider URL. Defaults to a full-page
   * navigation (`window.location.href = url`); pass an in-app browser opener on
   * native, or a router's external navigation.
   */
  navigate?: (url: string) => void
  /**
   * Explicit auth client used to establish the session after the callback
   * exchange. Defaults to the injected client ({@link AuthKey}) when the
   * composable runs during component setup — pass one explicitly for
   * callers/tests outside an auth provider.
   */
  authClient?: OAuthSessionClient
}

/** OAuth configuration for {@link useOAuth}: the app's `oauthConfig`, named as in every binding. */
export type UseOAuthConfig = UseOAuthOptions

/**
 * Return type for the {@link useOAuth} composable.
 */
export interface UseOAuthReturn {
  /** Available OAuth provider names. */
  providers: ComputedRef<string[]>
  /** Builds the OAuth initiation URL for a provider. */
  getOAuthUrl: (provider: string) => string
  /** Full-page redirect to the provider's OAuth initiation endpoint. */
  redirect: (provider: string) => void
  /**
   * Open the provider in a popup so the opener page does NOT navigate. On success
   * the session is established in the opener in place and `onSuccess` fires;
   * on failure `onError` fires. Falls back to a full-page {@link redirect}
   * when the popup is blocked.
   */
  loginViaPopup: (provider: string) => void
  /**
   * Handles an OAuth callback: when the current URL carries a `code` param and
   * a provider was stashed by {@link redirect}, exchanges the code for a
   * session. A guarded no-op otherwise. Runs automatically on mount when the
   * composable is used inside a component; exposed for manual invocation
   * outside components (e.g. tests or custom callback screens).
   */
  handleCallback: () => Promise<void>
}

/**
 * Composable for OAuth authentication.
 *
 * Reads OAuth configuration from the provided options and provides helpers to
 * build OAuth URLs and start a login (full-page or popup). When used inside a
 * component, it automatically handles OAuth callbacks on mount by detecting
 * `code` and `state` URL parameters and exchanging them for a session — and,
 * when the callback is running inside a popup we opened, relaying the result to
 * the opener instead.
 *
 * The options may be reactive (a ref or a getter) and are followed on the same
 * component, the way React re-renders `useOAuth`: `providers` recomputes, and
 * every helper (`getOAuthUrl`, `redirect`, `loginViaPopup`, the callbacks and
 * the `navigate` option) reads the options at the moment it runs.
 *
 * @param options - OAuth configuration (base URL, providers, endpoint paths,
 *   callbacks, navigate, auth client); may be reactive (a ref or a getter),
 *   and a change is followed by every later helper call.
 * @returns Available providers, a URL builder, a redirect method, and a popup login method.
 */
export function useOAuth(options?: MaybeRefOrGetter<UseOAuthOptions | undefined>): UseOAuthReturn {
  const initial = toValue(options)

  // Resolve the auth client AT CREATION TIME — `inject` only works during
  // component setup, never inside the async callback. An explicit
  // `options.authClient` wins; the `getCurrentInstance()` guard keeps the
  // composable callable outside components (where injection is unavailable).
  const injectedClient = getCurrentInstance() ? inject(AuthKey, null) : null
  const authClient: OAuthSessionClient | null = initial?.authClient ?? injectedClient

  // Whether the host is mounted, read when a flow settles. Set at setup, so a
  // callback exchange started on the first mount still reports its result.
  let mounted = true
  let activeChannel: BroadcastChannel | null = null
  let relayFallbackTimer: ReturnType<typeof setTimeout> | null = null
  if (getCurrentInstance()) {
    onMounted(() => {
      mounted = true
    })
  }
  if (getCurrentInstance()) {
    onMounted(() => {
      void handleCallback()
    })
  }
  if (getCurrentScope()) {
    onScopeDispose(() => {
      mounted = false
      if (relayFallbackTimer !== null) {
        clearTimeout(relayFallbackTimer)
        relayFallbackTimer = null
      }
      if (activeChannel) {
        try {
          activeChannel.close()
        } catch (_error) {
          /* best-effort */
        }
        activeChannel = null
      }
    })
  }

  const providers = computed(() => toValue(options)?.oauthProviders ?? [])

  const getOAuthUrl = (provider: string): string => {
    // Encode the provider as a single path segment so a (future) caller passing an
    // untrusted value can never inject a path/query/scheme into the opened URL —
    // defense-in-depth on top of the upstream static provider allowlist. Plain
    // provider names ('github', 'google') pass through unchanged.
    const current = toValue(options)
    return `${current?.baseURL ?? ''}${current?.oauthEndpoint ?? '/oauth'}/${encodeURIComponent(provider)}`
  }

  /** Stash which provider initiated the flow so the callback knows it's ours. */
  const stashProvider = (provider: string): void => {
    try {
      sessionStorage.setItem('oauth_provider', provider)
    } catch (_error) {
      /* SSR-safe — sessionStorage is unavailable in SSR/sandboxed environments */
    }
  }

  /**
   * Append the current page's PATH as `redirect_to` so the api's initiation
   * endpoint (`GET /users/oauth/:provider`) builds a provider `redirect_uri`
   * that lands the callback back on THIS page — the one with `useOAuth`
   * mounted (e.g. `/login`) — instead of the app root, where nothing may be
   * listening for the `code` param. Path only (no origin/query): the server
   * validates it as a same-origin absolute path, so it can never become an
   * open redirect. Servers that predate the param simply ignore it.
   */
  const withReturnPath = (url: string): string => {
    const path = typeof window !== 'undefined' ? window.location.pathname : ''
    if (!path || path === '/') return url
    return `${url}${url.includes('?') ? '&' : '?'}redirect_to=${encodeURIComponent(path)}`
  }

  /**
   * Establish the authenticated session from an exchange result: seed the access
   * token + user and let `initialize()` flip `authenticated`. Mirrors what
   * `authClient.login()` does for password login. Returns whether a user was set
   * (a result with no user is not a real session).
   */
  const establishSession = async (
    token: string | null | undefined,
    user: unknown,
  ): Promise<boolean> => {
    // Seed the token via the auth client's configured token storage adapter
    // (in-memory by default) — NOT localStorage directly. Writing the bearer
    // token to localStorage violates the in-memory-default storage contract and
    // makes it JS-readable (XSS-exfiltratable).
    if (!authClient) return Boolean(user && typeof user === 'object')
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
    const navigateOption = toValue(options)?.navigate
    if (navigateOption) navigateOption(url)
    else window.location.href = url
  }

  const redirect = (provider: string): void => {
    stashProvider(provider)
    leaveFor(withReturnPath(getOAuthUrl(provider)))
  }

  // The currently-open OAuth popup, so a second click focuses it instead of
  // stacking a second flow (the relay gates already fail safe, but one window is
  // cleaner and avoids an orphaned listener until the timeout reaps it).
  let activePopup: Window | null = null

  const loginViaPopup = (provider: string): void => {
    // A flow is already open — focus it rather than starting another.
    if (activePopup && !activePopup.closed) {
      try {
        activePopup.focus()
      } catch (_error) {
        /* best-effort focus */
      }
      return
    }
    // The config the flow starts with. React's closure captures the render's
    // config for the flow's whole life: a relay reports to the callbacks the
    // flow was started with, not to whatever the options hold by then.
    const config = toValue(options)
    stashProvider(provider)
    const url = withReturnPath(getOAuthUrl(provider))

    // A named popup. We intentionally do NOT pass `noopener` — the popup needs
    // `window.opener` to relay its result back. The window only ever navigates
    // to OUR api → the trusted provider → OUR origin, so this is the standard
    // OAuth-popup trade-off (a malicious *provider* could touch `window.opener`,
    // which is out of scope; we don't open attacker-controlled URLs here).
    const features = 'popup=yes,width=520,height=680,menubar=no,toolbar=no,location=yes'
    const popup = window.open(url, OAUTH_POPUP_WINDOW_NAME, features)

    // Popup blocked (or unavailable) → fall back to a full-page redirect so login
    // still works. No listener is registered in this branch.
    if (!popup) {
      leaveFor(url)
      return
    }
    activePopup = popup

    let settled = false
    const hadAuthCookie = hasAuthSessionHintCookie()
    const timers: {
      closed?: ReturnType<typeof setInterval>
      timeout?: ReturnType<typeof setTimeout>
    } = {}
    let channel: BroadcastChannel | null = null

    const cleanup = (): void => {
      window.removeEventListener('message', onMessage)
      if (channel) {
        try {
          channel.close()
        } catch (_error) {
          /* best-effort */
        }
        if (activeChannel === channel) activeChannel = null
        channel = null
      }
      if (timers.closed) clearInterval(timers.closed)
      if (timers.timeout) clearTimeout(timers.timeout)
      if (activePopup === popup) activePopup = null
    }

    const recoverFromCookieSession = (): void => {
      if (!authClient) {
        if (mounted) config?.onSuccess?.()
        return
      }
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
            config?.onSuccess?.()
          }
        })
        .catch((_error) => {
          // Best-effort — opener stays on current view if cookie restore failed.
        })
    }

    const onMessage = (event: MessageEvent): void => {
      // SECURITY — accept the result ONLY from our own origin, ONLY from the exact
      // popup window we opened, and ONLY when it carries our private type. Any one
      // failing means a forged / unrelated message: ignore it silently. This is
      // what prevents a malicious page from injecting a session.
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
        /* already closed — nothing to do */
      }
      if (data.ok) {
        void establishSession(data.token, data.user).then((ok) => {
          if (!mounted) return
          if (ok) config?.onSuccess?.()
          else config?.onError?.(oauthFailed())
        })
      } else if (mounted) {
        config?.onError?.(typeof data.error === 'string' ? data.error : oauthFailed())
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
            /* best-effort */
          }
          recoverFromCookieSession()
        }
      } catch (_error) {
        channel = null
      }
    }

    // The user closed the popup without completing — silently stop waiting (no
    // error toast for a deliberate cancel) and release the listener. If the
    // popup minted a fresh cookie session before closing (severed opener),
    // adopt it instead of leaving the opener signed out.
    timers.closed = setInterval(() => {
      if (popup.closed && !settled) {
        settled = true
        cleanup()
        if (!hadAuthCookie && hasAuthSessionHintCookie()) {
          recoverFromCookieSession()
        }
      }
    }, 500)

    // Hard safety timeout so a wedged popup never leaks a listener forever.
    timers.timeout = setTimeout(() => {
      if (!settled) {
        settled = true
        cleanup()
        try {
          popup.close()
        } catch (_error) {
          /* best-effort */
        }
      }
    }, OAUTH_POPUP_TIMEOUT_MS)
  }

  /** The callback body, shared by the mount hook and the manual `handleCallback`. */
  const handleCallback = async (): Promise<void> => {
    if (typeof window === 'undefined') return

    // The config the exchange starts with — React's effect closure captures the
    // running render's config, so the exchange reports to the callbacks and the
    // endpoints the flow started with.
    const config = toValue(options)
    const baseURL = config?.baseURL ?? ''
    const loginEndpoint = config?.loginEndpoint ?? '/users/log-in/oauth'

    const params = new URLSearchParams(window.location.search)
    const code = params.get('code')
    const state = params.get('state')

    if (!code) return

    // Retrieve the provider that initiated the flow: prefer sessionStorage,
    // falling back to the readable `mol_oauth_provider` cookie set by the API's
    // initiation endpoint (survives iOS WebKit cross-site swaps and new tabs).
    let provider: string | null = null
    try {
      provider = sessionStorage.getItem('oauth_provider')
    } catch (_error) {
      /* SSR-safe — sessionStorage is unavailable in SSR/sandboxed environments */
    }
    if (!provider) {
      provider = readOAuthProviderCookie()
    }
    if (!provider) return

    // Are we the OAuth popup we opened? Relay the result to the opener instead of
    // establishing the session in this (about-to-close) window. Gated on BOTH the
    // window name AND window.opener so a normal full-page callback never relays.
    const inPopup = !!window.opener && window.name === OAUTH_POPUP_WINDOW_NAME

    // Clean up URL (remove code/state params), sessionStorage, and provider hint cookie
    const cleanUrl = new URL(window.location.href)
    cleanUrl.searchParams.delete('code')
    cleanUrl.searchParams.delete('state')
    window.history.replaceState({}, '', cleanUrl.toString())
    try {
      sessionStorage.removeItem('oauth_provider')
    } catch (_error) {
      /* SSR-safe — sessionStorage is unavailable in SSR/sandboxed environments */
    }
    clearOAuthProviderCookie()

    /** Relay a result to the opener (popup path) — origin-pinned, never `'*'`. */
    const relayToOpener = (message: OAuthRelayMessage): void => {
      try {
        // targetOrigin is our OWN origin: the browser delivers the message (and the
        // token it carries) ONLY if the opener is still on this origin. Never '*'.
        window.opener?.postMessage(message, window.location.origin)
      } catch (_error) {
        /* opener gone / cross-origin — the opener's close-poll will recover */
      }
      try {
        window.close()
      } catch (_error) {
        /* best-effort */
      }
      if (relayFallbackTimer !== null) clearTimeout(relayFallbackTimer)
      relayFallbackTimer = setTimeout(() => {
        relayFallbackTimer = null
        if (window.closed || !mounted) return
        if (message.ok) {
          void establishSession(message.token, message.user).then((ok) => {
            if (!mounted) return
            if (ok) config?.onSuccess?.()
            else config?.onError?.(oauthFailed())
          })
        } else {
          config?.onError?.(typeof message.error === 'string' ? message.error : oauthFailed())
        }
      }, OAUTH_POPUP_CLOSE_FALLBACK_MS)
    }

    // Exchange code for session
    try {
      const response = await fetch(`${baseURL}${loginEndpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include', // Send cookies (oauth_state) for state validation
        body: JSON.stringify({
          server: provider,
          code,
          state: state || undefined,
          redirect_uri: window.location.origin,
        }),
      })

      if (!response.ok) {
        // A body that is not JSON: report the generic failure. The parse error is
        // intentionally ignored — the fallback error below already carries the
        // failure to the opener or the callbacks.
        const data = await response.json().catch((_error: unknown) => ({ error: oauthFailed() }))
        const error = data.error || oauthFailed()
        if (inPopup) {
          relayToOpener({ type: OAUTH_RESULT_MESSAGE_TYPE, ok: false, error })
          return
        }
        if (mounted) config?.onError?.(error)
        return
      }

      // A body that is not JSON carries no user; the token comes from the header.
      const data: unknown = await response.json().catch((_error: unknown) => null)
      // Store the token from the response
      const token = extractAuthToken(response)

      // The authenticated user is `props` (molecule resource convention) or `user`
      // (generic AuthResult). OAuth issues no refresh token, so we carry the token +
      // user to whoever will own the session.
      const user =
        data && typeof data === 'object'
          ? ((data as { props?: unknown; user?: unknown }).props ??
            (data as { props?: unknown; user?: unknown }).user ??
            null)
          : null

      if (inPopup) {
        // Relay to the opener — it (same origin) establishes the session in place.
        // Do NOT establish it here; this window is about to close.
        relayToOpener({ type: OAUTH_RESULT_MESSAGE_TYPE, ok: true, token, user })
        return
      }

      // Full-page callback: establish the session here, notify any opener tab
      // whose `window.opener` was severed across cross-site navigation, then fire onSuccess.
      const ok = await establishSession(token, user)
      if (ok) broadcastOAuthSessionEstablished()
      if (!mounted) return
      if (ok) config?.onSuccess?.()
      else config?.onError?.(oauthFailed())
    } catch (err) {
      const error = err instanceof Error ? err.message : oauthFailed()
      if (inPopup) {
        relayToOpener({ type: OAUTH_RESULT_MESSAGE_TYPE, ok: false, error })
        return
      }
      if (mounted) config?.onError?.(error)
    }
  }

  return {
    providers,
    getOAuthUrl,
    redirect,
    loginViaPopup,
    handleCallback,
  }
}
