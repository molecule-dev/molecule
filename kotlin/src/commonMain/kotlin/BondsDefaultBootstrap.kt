package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope

// ============================================================================
// @molecule/app-bonds-default & @molecule/app-bonds-default-{angular,react,solid,svelte,vue}
// ============================================================================

/** Canonical deterministic order of the 9 universal app-side default bonds. */
val DEFAULT_BOND_ORDER: List<String> =
  listOf(
    "state",
    "fonts",
    "routing",
    "storage",
    "styling",
    "theme",
    "ui-class-map",
    "icons",
    "clipboard",
  )

/** All 10 subpath-only optional async bond module names (kept off the root barrel). */
val OPTIONAL_BOND_MODULES: List<String> =
  listOf(
    "charts-chartjs",
    "client-search-minisearch",
    "code-editor-monaco",
    "command-palette-cmdk",
    "drag-drop-dndkit",
    "keyboard-shortcuts-hotkeys",
    "maps-leaflet",
    "realtime-socketio",
    "video-hls",
    "virtual-scroll-tanstack",
  )

/** Summary returned by [setupAllDefaultBonds]. */
data class DefaultBondsSetupReport(
  val framework: FrameworkTarget,
  val wiredBonds: List<String>,
  val routingBondPackage: String,
  val bondsPackage: String,
)

/** Returns the default routing bond package corresponding to [target]. */
fun defaultRoutingBondPackageFor(target: FrameworkTarget): String =
  when (target) {
    FrameworkTarget.Angular -> "@molecule/app-routing-angular-router"
    FrameworkTarget.React -> "@molecule/app-routing-react-router"
    FrameworkTarget.ReactNative -> "@molecule/app-routing-react-navigation"
    FrameworkTarget.Solid -> "@molecule/app-routing-solid-router"
    FrameworkTarget.Svelte -> "@molecule/app-routing-sveltekit"
    FrameworkTarget.Vue -> "@molecule/app-routing-vue-router"
    FrameworkTarget.Compose -> "@molecule/app-routing-compose"
  }

/** Returns the `@molecule/app-bonds-default*` package name corresponding to [target]. */
fun defaultBondsPackageFor(target: FrameworkTarget): String =
  when (target) {
    FrameworkTarget.Angular -> "@molecule/app-bonds-default-angular"
    FrameworkTarget.React -> "@molecule/app-bonds-default-react"
    FrameworkTarget.Solid -> "@molecule/app-bonds-default-solid"
    FrameworkTarget.Svelte -> "@molecule/app-bonds-default-svelte"
    FrameworkTarget.Vue -> "@molecule/app-bonds-default-vue"
    FrameworkTarget.ReactNative, FrameworkTarget.Compose -> "@molecule/app-bonds-default"
  }

/** Builds a default Tailwind-shaped [UIClassMap] covering all 43 UI kit components. */
fun createDefaultTailwindClassMap(): UIClassMap =
  extendClassMap(
    createEchoClassMap(),
    overrides =
      mapOf(
        "accordion" to "divide-y divide-border rounded-lg border border-border",
        "alert" to "flex items-start gap-3 rounded-lg border p-4 text-sm",
        "authGuard" to "contents",
        "avatar" to "inline-flex items-center justify-center rounded-full bg-surface-secondary font-medium",
        "badge" to "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
        "button" to "inline-flex items-center justify-center rounded-md px-4 py-2 font-medium transition-colors",
        "card" to "rounded-lg border border-border bg-surface p-4 shadow-sm",
        "checkbox" to "h-4 w-4 rounded border border-border text-primary",
        "confirmButton" to "inline-flex items-center justify-center rounded-md px-4 py-2 font-medium",
        "confirmDialog" to "rounded-lg border border-border bg-surface p-6 shadow-xl",
        "dropdown" to "relative inline-block text-left",
        "emptyState" to "flex flex-col items-center justify-center gap-2 p-8 text-center",
        "floatingInput" to "relative w-full",
        "form" to "space-y-4",
        "icon" to "inline-block shrink-0",
        "input" to "w-full rounded-md border border-border bg-background px-3 py-2 text-sm",
        "languagePicker" to "inline-flex items-center gap-2",
        "layout" to "mx-auto w-full max-w-7xl px-4",
        "loadErrorBanner" to "flex items-center justify-between gap-3 rounded-lg border border-error p-3 text-sm",
        "modal" to "fixed inset-0 z-50 flex items-center justify-center bg-overlay",
        "optimisticToggleButton" to "inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium",
        "pageHeader" to "flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4",
        "pageShell" to "min-h-screen bg-background text-foreground",
        "pagination" to "inline-flex items-center gap-2",
        "panelClose" to "inline-flex h-8 w-8 items-center justify-center rounded-md",
        "progress" to "h-2 w-full overflow-hidden rounded-full bg-surface-secondary",
        "promptDialog" to "rounded-lg border border-border bg-surface p-6 shadow-xl",
        "radioGroup" to "flex flex-col gap-2",
        "responsiveAppShell" to "flex min-h-screen flex-col md:flex-row",
        "select" to "w-full rounded-md border border-border bg-background px-3 py-2 text-sm",
        "separator" to "h-px w-full bg-border",
        "sidebarUserCard" to "flex items-center gap-3 rounded-lg p-2",
        "skeleton" to "animate-pulse rounded bg-surface-secondary",
        "spinner" to "inline-flex items-center justify-center",
        "switch" to "inline-flex h-6 w-11 items-center rounded-full transition-colors",
        "table" to "w-full border-collapse text-left text-sm",
        "tabs" to "flex border-b border-border gap-1",
        "textarea" to "w-full rounded-md border border-border bg-background px-3 py-2 text-sm",
        "themeToggle" to "inline-flex h-9 w-9 items-center justify-center rounded-md",
        "toast" to "flex items-center gap-3 rounded-lg border border-border bg-surface p-4 shadow-lg",
        "tooltip" to "z-50 rounded-md bg-foreground px-2 py-1 text-xs text-background shadow",
        "userMenu" to "relative inline-flex items-center",
        "userMenuPopover" to "rounded-lg border border-border bg-surface p-3 shadow-lg",
      ),
  )

/** Builds a synchronous default Molecule [IconSet] with standard UI icon glyphs. */
fun createDefaultIconSet(): IconSet =
  IconSet(
    mapOf(
      "check" to IconData(listOf(IconPath(d = "M4 10 L8 14 L16 6", width = 2f))),
      "x" to IconData(listOf(IconPath(d = "M5 5 L15 15 M15 5 L5 15", width = 2f))),
      "chevron-down" to IconData(listOf(IconPath(d = "M5 8 L10 13 L15 8", width = 2f))),
      "chevron-up" to IconData(listOf(IconPath(d = "M5 12 L10 7 L15 12", width = 2f))),
      "chevron-left" to IconData(listOf(IconPath(d = "M12 5 L7 10 L12 15", width = 2f))),
      "chevron-right" to IconData(listOf(IconPath(d = "M8 5 L13 10 L8 15", width = 2f))),
      "info" to IconData(listOf(IconPath(d = "M10 4 L10 6 M10 9 L10 16", width = 2f))),
      "alert-triangle" to IconData(listOf(IconPath(d = "M10 3 L18 17 L2 17 Z", width = 2f))),
      "alert-circle" to IconData(listOf(IconPath(d = "M10 5 L10 11 M10 14 L10 15", width = 2f))),
      "check-circle" to IconData(listOf(IconPath(d = "M6 10 L9 13 L14 7", width = 2f))),
      "search" to IconData(listOf(IconPath(d = "M4 9 L14 9 M13 13 L17 17", width = 2f))),
      "menu" to IconData(listOf(IconPath(d = "M3 5 L17 5 M3 10 L17 10 M3 15 L17 15", width = 2f))),
      "sun" to IconData(listOf(IconPath(d = "M10 2 L10 5 M10 15 L10 18 M2 10 L5 10 M15 10 L18 10", width = 2f))),
      "moon" to IconData(listOf(IconPath(d = "M13 3 L7 10 L13 17", width = 2f))),
      "user" to IconData(listOf(IconPath(d = "M6 16 L10 12 L14 16", width = 2f))),
      "settings" to IconData(listOf(IconPath(d = "M4 10 L16 10 M10 4 L10 16", width = 2f))),
      "log-out" to IconData(listOf(IconPath(d = "M8 4 L4 4 L4 16 L8 16 M11 7 L16 10 L11 13", width = 2f))),
      "globe" to IconData(listOf(IconPath(d = "M2 10 L18 10 M10 2 L10 18", width = 2f))),
      "loader" to IconData(listOf(IconPath(d = "M10 2 L10 6 M10 14 L10 18", width = 2f))),
    ),
  )

private class PersistentDefaultThemeProvider(
  private val delegate: InMemoryThemeProvider,
  private val storage: Storage?,
  private val persistKey: String?,
) : ThemeProvider {
  override fun getTheme(): AppTheme = delegate.getTheme()

  override fun setTheme(theme: AppTheme) {
    delegate.setTheme(theme)
    persist(theme.name)
  }

  override fun setTheme(name: String) {
    delegate.setTheme(name)
    persist(delegate.getTheme().name)
  }

  override fun toggleMode() {
    delegate.toggleMode()
    persist(delegate.getTheme().name)
  }

  override fun subscribe(listener: (AppTheme) -> Unit): () -> Unit = delegate.subscribe(listener)

  override fun getThemes(): List<AppTheme> = delegate.getThemes()

  override fun getServerTheme(): AppTheme? = delegate.getServerTheme()

  private fun persist(name: String) {
    val key = persistKey ?: return
    val store = storage ?: return
    try {
      store.put(key, name)
    } catch (_: Throwable) {
      // Storage persistence is best-effort for default theme setup.
    }
  }
}

/** Wires the default [StateProvider] into [registry]. */
fun setupDefaultState(
  registry: Registry,
  provider: StateProvider = FlowStateProvider,
): StateProvider {
  registry.bond(Services.state, provider)
  return provider
}

/** Wires the default Arimo [FontBook] into [registry]. */
fun setupDefaultFonts(
  registry: Registry,
  fontPackage: String = "@molecule/app-fonts-arimo",
): FontBook {
  val book = FontBook().apply { setFont(fontPackage) }
  registry.bond(fontsKey, book)
  return book
}

/** Wires the default [Navigation] router for [frameworkTarget] into [registry]. */
fun setupDefaultRouting(
  registry: Registry,
  frameworkTarget: FrameworkTarget = FrameworkTarget.React,
  entries: List<String> = listOf("/"),
  routes: List<RouteDefinition> = emptyList(),
): Navigation {
  val router =
    Navigation(
      entries = entries,
      routes = routes,
      hashMode = frameworkTarget == FrameworkTarget.Svelte && entries.firstOrNull()?.startsWith("#") == true,
    )
  registry.setRouter(router)
  return router
}

/** Wires the default [Storage] into [registry]. */
fun setupDefaultStorage(
  registry: Registry,
  storage: Storage = MemoryStorage(),
): Storage {
  registry.bond(Services.storage, storage)
  return storage
}

/** Wires the default [TailwindStylingProvider] and class merger into [registry]. */
fun setupDefaultStyling(registry: Registry): TailwindStylingProvider {
  val provider = setupTailwindStyling()
  registry.bond(stylingKey, provider)
  return provider
}

/**
 * Wires the default light+dark [ThemeProvider] (restoring from [persistKey] in bonded storage
 * when present) into [registry].
 */
fun setupDefaultTheme(
  registry: Registry,
  themes: List<AppTheme> = listOf(lightTheme, darkTheme),
  defaultThemeName: String = "light",
  persistKey: String? = "molecule-theme",
): ThemeProvider {
  val storage = registry.get(Services.storage)
  val savedName =
    persistKey?.let { key ->
      try {
        storage?.get(key)
      } catch (_: Throwable) {
        null
      }
    }
  val resolvedInitial =
    themes.firstOrNull { it.name == savedName }
      ?: themes.firstOrNull { it.name == defaultThemeName }
      ?: themes.first()
  val provider =
    PersistentDefaultThemeProvider(
      delegate = InMemoryThemeProvider(initialThemes = themes, initialTheme = resolvedInitial, serverTheme = themes.first()),
      storage = storage,
      persistKey = persistKey,
    )
  registry.setThemeProvider(provider)
  registry.bond(Services.theme, false)
  return provider
}

/** Wires the default Tailwind [UIClassMap] into [registry]. */
fun setupDefaultUiClassMap(
  registry: Registry,
  classMap: UIClassMap = createDefaultTailwindClassMap(),
): UIClassMap {
  registry.setClassMap(classMap)
  return classMap
}

/** Wires the default Molecule [IconSet] into [registry]. */
fun setupDefaultIcons(
  registry: Registry,
  iconSet: IconSet = createDefaultIconSet(),
): IconSet {
  registry.setIconSet(iconSet)
  return iconSet
}

/** Wires the default [Clipboard] provider into [registry]. */
fun setupDefaultClipboard(
  registry: Registry,
  clipboard: Clipboard = RichClipboard(),
): Clipboard {
  registry.bond(Device.clipboard, clipboard)
  return clipboard
}

/**
 * Wires all 9 universal app-side bonds in [DEFAULT_BOND_ORDER]
 * (`state`, `fonts`, `routing`, `storage`, `styling`, `theme`, `ui-class-map`, `icons`, `clipboard`).
 */
fun setupAllDefaultBonds(
  registry: Registry,
  frameworkTarget: FrameworkTarget = FrameworkTarget.React,
  storage: Storage = MemoryStorage(),
  clipboard: Clipboard = RichClipboard(),
): DefaultBondsSetupReport {
  val wired = mutableListOf<String>()
  setupDefaultState(registry)
  wired += "state"
  setupDefaultFonts(registry)
  wired += "fonts"
  setupDefaultRouting(registry, frameworkTarget)
  wired += "routing"
  setupDefaultStorage(registry, storage)
  wired += "storage"
  setupDefaultStyling(registry)
  wired += "styling"
  setupDefaultTheme(registry)
  wired += "theme"
  setupDefaultUiClassMap(registry)
  wired += "ui-class-map"
  setupDefaultIcons(registry)
  wired += "icons"
  setupDefaultClipboard(registry, clipboard)
  wired += "clipboard"
  return DefaultBondsSetupReport(
    framework = frameworkTarget,
    wiredBonds = wired.toList(),
    routingBondPackage = defaultRoutingBondPackageFor(frameworkTarget),
    bondsPackage = defaultBondsPackageFor(frameworkTarget),
  )
}

// --- Auth & HTTP Factories ---

internal val httpAuthTokenSourceKey = Key<() -> String?>("http-auth-token-source")

/** Handle returned by default HTTP client factories. */
data class DefaultHttpClientHandle(
  val httpClient: AppHttpClient,
  val setupHttpDefault: (Registry) -> Unit,
)

/** Creates a default fetch-backed [AppHttpClient] and its [Registry] wiring closure. */
fun createDefaultHttpClient(
  baseURL: String,
  executor: RawHttpExecutor,
  authGate: AuthGateController = AuthGateController(),
): DefaultHttpClientHandle {
  val httpClient = createFetchClient(HttpClientConfig(baseURL = baseURL), executor, authGate)
  return DefaultHttpClientHandle(
    httpClient = httpClient,
    setupHttpDefault = { registry ->
      registry.setHttpClient(httpClient)
      registry.get(httpAuthTokenSourceKey)?.let { source ->
        httpClient.setAuthTokenResolver(source)
        httpClient.setAuthToken(source())
      }
    },
  )
}

/** Configuration for [createDefaultHttpClientWithAuthBearer]. */
data class AuthBearerHttpOptions(
  val baseURL: String,
  val withCredentials: Boolean = false,
  val stripApiPrefix: Boolean = false,
  val getToken: () -> String?,
  val authScheme: String = "Bearer",
)

private fun stripApiSegmentIfNeeded(
  url: String,
  baseURL: String,
): String {
  val cleanBase = baseURL.trimEnd('/')
  if (cleanBase.isEmpty()) {
    return if (url.startsWith("/api/")) "/" + url.removePrefix("/api/") else url
  }
  if (cleanBase.endsWith("/api")) {
    return url.replace("$cleanBase/api/", "$cleanBase/")
  }
  val prefix = "$cleanBase/api/"
  return if (url.startsWith(prefix)) "$cleanBase/${url.removePrefix(prefix)}" else url
}

/**
 * Creates a fetch-backed [AppHttpClient] configured with [AuthBearerHttpOptions.authScheme],
 * optional `/api/` prefix stripping, and a request interceptor reading [AuthBearerHttpOptions.getToken].
 */
fun createDefaultHttpClientWithAuthBearer(
  options: AuthBearerHttpOptions,
  executor: RawHttpExecutor,
  authGate: AuthGateController = AuthGateController(),
): DefaultHttpClientHandle {
  val httpClient =
    createFetchClient(
      config =
        HttpClientConfig(
          baseURL = options.baseURL,
          withCredentials = options.withCredentials,
          authScheme = options.authScheme,
        ),
      executor = executor,
      authGate = authGate,
    )
  httpClient.addRequestInterceptor { config ->
    var updated = config
    if (options.stripApiPrefix) {
      updated = updated.copy(url = stripApiSegmentIfNeeded(updated.url, options.baseURL))
    }
    val token = options.getToken()
    if (!token.isNullOrBlank()) {
      val headers = updated.headers.toMutableMap()
      val existingKey = headers.keys.firstOrNull { it.equals("Authorization", ignoreCase = true) }
      if (existingKey != null && existingKey != "Authorization") {
        headers.remove(existingKey)
      }
      headers["Authorization"] = "${options.authScheme} $token"
      updated = updated.copy(headers = headers)
    }
    updated
  }
  return DefaultHttpClientHandle(
    httpClient = httpClient,
    setupHttpDefault = { registry ->
      registry.setHttpClient(httpClient)
      registry.get(httpAuthTokenSourceKey)?.let { source ->
        httpClient.setAuthTokenResolver(source)
        httpClient.setAuthToken(source())
      }
    },
  )
}

/** Handle returned by default auth client factories. */
data class DefaultAuthClientHandle<T>(
  val authClient: ConfigurableAuthClient<T>,
  val authGate: AuthGateController,
  val setupAuthDefault: (Registry) -> Unit,
)

/** Creates a default [JwtAuthClient] and its [Registry] wiring closure. */
fun <T> createDefaultAuthClient(
  authConfig: AuthClientConfig<T>,
  httpClient: AppHttpClient,
  scope: CoroutineScope? = null,
): DefaultAuthClientHandle<T> {
  val authClient = createJwtAuthClient(authConfig, httpClient, scope)
  return DefaultAuthClientHandle(
    authClient = authClient,
    authGate = AuthGateController(),
    setupAuthDefault = { registry -> registry.setAuthClient(authClient) },
  )
}

/**
 * Creates a default [JwtAuthClient] whose `setupAuthDefault` wires:
 * 1. `AuthGateController` holding HTTP requests until `authClient.whenRestored()` settles
 * 2. Live `setAuthTokenSource` on the bonded HTTP client (and any HTTP client bonded later)
 * 3. An auth state listener mirroring `authClient.getAccessToken()` verbatim (including `null`
 *    for cookie sessions) and replacing any prior listener on repeated `setupAuthDefault` calls
 */
fun <T> createDefaultAuthClientWithHttpSync(
  authConfig: AuthClientConfig<T>,
  authHttpClient: AppHttpClient,
  authGate: AuthGateController = AuthGateController(),
  scope: CoroutineScope? = null,
): DefaultAuthClientHandle<T> {
  val authClient = createJwtAuthClient(authConfig, authHttpClient, scope)
  var unsubscribeAuthListener: (() -> Unit)? = null
  return DefaultAuthClientHandle(
    authClient = authClient,
    authGate = authGate,
    setupAuthDefault = { registry ->
      registry.setAuthClient(authClient)
      authGate.setAuthGate {
        authClient.whenRestored()
      }
      val tokenSource: () -> String? = { authClient.getAccessToken() }
      registry.bond(httpAuthTokenSourceKey, tokenSource)
      registry.setAuthTokenSource(tokenSource)
      registry.get(httpClientKey)?.setAuthToken(authClient.getAccessToken())

      unsubscribeAuthListener?.invoke()
      unsubscribeAuthListener =
        authClient.subscribe { state ->
          val bondedHttp = registry.get(httpClientKey) ?: return@subscribe
          bondedHttp.setAuthTokenResolver(tokenSource)
          if (state.status == AuthStatus.Unauthenticated) {
            bondedHttp.setAuthToken(null)
          } else {
            bondedHttp.setAuthToken(authClient.getAccessToken())
          }
        }
    },
  )
}

/**
 * Creates both a fetch-backed [AppHttpClient] and synced [JwtAuthClient], wiring `authGate`,
 * live token resolution, and auth-state token mirroring onto [Registry].
 */
fun <T> createDefaultAuthClientWithFetchClient(
  authConfig: AuthClientConfig<T>,
  baseURL: String,
  executor: RawHttpExecutor,
  withCredentials: Boolean = true,
  authGate: AuthGateController = AuthGateController(),
  scope: CoroutineScope? = null,
): DefaultAuthClientHandle<T> {
  val authHttp =
    createFetchClient(
      config =
        HttpClientConfig(
          baseURL = authConfig.baseURL.ifEmpty { baseURL },
          withCredentials = withCredentials,
          authScheme = authConfig.authScheme,
        ),
      executor = executor,
      authGate = authGate,
    )
  val synced = createDefaultAuthClientWithHttpSync(authConfig, authHttp, authGate, scope)
  return DefaultAuthClientHandle(
    authClient = synced.authClient,
    authGate = authGate,
    setupAuthDefault = { registry ->
      val appHttp =
        createFetchClient(
          config =
            HttpClientConfig(
              baseURL = baseURL,
              withCredentials = withCredentials,
              authScheme = authConfig.authScheme,
            ),
          executor = executor,
          authGate = authGate,
        )
      registry.setHttpClient(appHttp)
      synced.setupAuthDefault(registry)
    },
  )
}

// --- Application Bootstrapper ---

/** Options for [bootstrapApp] matching `@molecule/app-bonds-default-{angular,react,solid,svelte,vue}`. */
data class BootstrapAppOptions(
  val frameworkTarget: FrameworkTarget = FrameworkTarget.React,
  val registry: Registry = Registry(),
  val setupProviders: suspend (Registry) -> Unit,
  val initializeAuth: (suspend () -> Unit)? = null,
  val mount: () -> Unit,
  val registerPWA: (() -> Unit)? = null,
  val onAuthWarning: (Throwable) -> Unit = {},
)

/** Execution outcome returned by [bootstrapApp]. */
data class BootstrapAppResult(
  val frameworkTarget: FrameworkTarget,
  val mounted: Boolean,
  val authInitialized: Boolean,
  val authWarning: Throwable? = null,
  val pwaRegistered: Boolean = false,
  val steps: List<String> = emptyList(),
)

/**
 * Boots an application in canonical Molecule order:
 * 1. Awaits `setupProviders(registry)` BEFORE mounting, rethrowing on failure so a broken
 *    provider graph never mounts a blank app.
 * 2. Runs `initializeAuth()` best-effort: logs via `onAuthWarning` on failure while still mounting.
 * 3. Mounts the application via `mount()`.
 * 4. Calls optional `registerPWA()`.
 */
suspend fun bootstrapApp(options: BootstrapAppOptions): BootstrapAppResult {
  val steps = mutableListOf<String>()
  options.setupProviders(options.registry)
  steps += "setupProviders"

  var authInitialized = false
  var authWarning: Throwable? = null
  if (options.initializeAuth != null) {
    try {
      options.initializeAuth.invoke()
      authInitialized = true
      steps += "initializeAuth:ok"
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Throwable) {
      authWarning = error
      options.onAuthWarning(error)
      steps += "initializeAuth:warn"
    }
  }

  options.mount()
  steps += "mount"

  val pwaRegistered = options.registerPWA != null
  options.registerPWA?.invoke()
  if (pwaRegistered) {
    steps += "registerPWA"
  }

  return BootstrapAppResult(
    frameworkTarget = options.frameworkTarget,
    mounted = true,
    authInitialized = authInitialized,
    authWarning = authWarning,
    pwaRegistered = pwaRegistered,
    steps = steps.toList(),
  )
}

/** Convenience overload of [bootstrapApp] wired directly to a [ConfigurableAuthClient]. */
suspend fun bootstrapApp(
  registry: Registry,
  authClient: ConfigurableAuthClient<*>,
  setupProviders: suspend (Registry) -> Unit,
  mount: () -> Unit,
  frameworkTarget: FrameworkTarget = FrameworkTarget.React,
  registerPWA: (() -> Unit)? = null,
  onAuthWarning: (Throwable) -> Unit = {},
): BootstrapAppResult =
  bootstrapApp(
    BootstrapAppOptions(
      frameworkTarget = frameworkTarget,
      registry = registry,
      setupProviders = setupProviders,
      initializeAuth = { authClient.initialize() },
      mount = mount,
      registerPWA = registerPWA,
      onAuthWarning = onAuthWarning,
    ),
  )
