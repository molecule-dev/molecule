package dev.molecule

import io.ktor.http.decodeURLPart
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

// ============================================================================
// 34. @molecule/app-routing-react-router
// ============================================================================

enum class ReactRouterMode { Browser, Hash, Memory, Static }

data class ReactRouterOptions(
  val mode: ReactRouterMode = ReactRouterMode.Browser,
  val initialEntries: List<String> = listOf("/"),
  val routes: List<RouteDefinition> = emptyList(),
  val basePath: String = "",
  val signInPath: String? = DEFAULT_SIGN_IN_PATH,
  val disableTransitions: Boolean = true,
)

class ReactRouterAdapter(
  val options: ReactRouterOptions = ReactRouterOptions(),
  registry: Registry? = null,
) : AppRouter {
  val router: Navigation =
    Navigation(
      entries = options.initialEntries,
      routes = options.routes,
      basePath = options.basePath,
      hashMode = options.mode == ReactRouterMode.Hash,
    )

  private var committed: RouteLocation = router.getLocation()
  private var commitCount: Int = 0
  private var signedOutRedirectAttached: Boolean = false
  private var signedOutUnsub: (() -> Unit)? = null

  val committedLocation: RouteLocation get() = committed
  val syncCommitCount: Int get() = commitCount

  init {
    registry?.setRouter(router)
    router.subscribe { loc, _ ->
      committed = loc
      commitCount++
    }
  }

  override val location: StateFlow<RouteLocation> get() = router.location

  override fun getLocation(): RouteLocation = router.getLocation()

  override fun getParams(): Map<String, String> = router.getParams()

  override fun getQuery(): RouteQuery = router.getQuery()

  override fun getQueryParam(key: String): String? = router.getQueryParam(key)

  override fun getHash(): String = router.getHash()

  override fun isActive(
    path: String,
    exact: Boolean,
  ): Boolean = router.isActive(path, exact)

  override fun createHref(path: String): String = router.createHref(path)

  override fun generatePath(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
  ): String = router.generatePath(name, params, query)

  override suspend fun navigate(
    path: String,
    options: NavigateOptions,
  ): Boolean {
    if (this.options.mode == ReactRouterMode.Static) {
      return false
    }
    return router.navigate(path, options)
  }

  override suspend fun navigateTo(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
    options: NavigateOptions,
  ): Boolean {
    if (this.options.mode == ReactRouterMode.Static) {
      return false
    }
    return router.navigateTo(name, params, query, options)
  }

  override fun go(delta: Int) {
    if (options.mode == ReactRouterMode.Static) return
    router.go(delta)
  }

  override fun back() {
    if (options.mode == ReactRouterMode.Static) return
    router.back()
  }

  override fun forward() {
    if (options.mode == ReactRouterMode.Static) return
    router.forward()
  }

  override fun subscribe(listener: RouteListener): () -> Unit = router.subscribe(listener)

  override fun addGuard(guard: RouteGuard): () -> Unit = router.addGuard(guard)

  fun registerRoutes(routes: List<RouteDefinition>) = router.registerRoutes(routes)

  fun getRoutes(): List<RouteDefinition> = router.getRoutes()

  fun attachSignedOutRedirect(
    scope: CoroutineScope,
    httpClient: AppHttpClient,
    authStatusProvider: () -> AuthStatus,
  ): () -> Unit {
    val targetSignIn = options.signInPath ?: return {}
    if (options.mode == ReactRouterMode.Static) return {}
    if (signedOutRedirectAttached) return { detachSignedOutRedirect() }
    signedOutRedirectAttached = true
    val unsub =
      redirectSignedOutRejections(
        scope = scope,
        router = router,
        httpClient = httpClient,
        authStatusProvider = authStatusProvider,
        signInPath = targetSignIn,
      )
    signedOutUnsub = unsub
    return { detachSignedOutRedirect() }
  }

  private fun detachSignedOutRedirect() {
    signedOutUnsub?.invoke()
    signedOutUnsub = null
    signedOutRedirectAttached = false
  }

  override fun destroy() {
    detachSignedOutRedirect()
    router.destroy()
  }
}

fun createReactRouter(
  options: ReactRouterOptions = ReactRouterOptions(),
  registry: Registry? = null,
): ReactRouterAdapter = ReactRouterAdapter(options, registry)

// ============================================================================
// 35. @molecule/app-routing-next
// ============================================================================

data class MiddlewareRequest(
  val url: String,
  val pathname: String,
  val cookies: Map<String, String> = emptyMap(),
  val headers: Map<String, String> = emptyMap(),
)

sealed interface MiddlewareCheckOutcome {
  object Allow : MiddlewareCheckOutcome

  object Deny : MiddlewareCheckOutcome

  data class RedirectTo(
    val location: String,
  ) : MiddlewareCheckOutcome
}

data class MiddlewareRule(
  val match: String,
  val check: suspend (MiddlewareRequest) -> MiddlewareCheckOutcome,
)

sealed interface MiddlewareResult {
  object Continue : MiddlewareResult

  data class Redirect(
    val location: String,
  ) : MiddlewareResult
}

private fun wildcardMatchRegex(pattern: String): Regex {
  val escaped = pattern.split('*').joinToString(".*") { Regex.escape(it) }
  return Regex("^$escaped$")
}

fun createMiddlewareGuard(rules: List<MiddlewareRule>): suspend (MiddlewareRequest) -> MiddlewareResult {
  val compiled = rules.map { rule -> wildcardMatchRegex(rule.match) to rule }
  return { request ->
    var finalResult: MiddlewareResult = MiddlewareResult.Continue
    for ((regex, rule) in compiled) {
      if (regex.matches(request.pathname)) {
        when (val outcome = rule.check(request)) {
          MiddlewareCheckOutcome.Allow -> Unit
          MiddlewareCheckOutcome.Deny -> {
            finalResult = MiddlewareResult.Redirect("/")
            break
          }
          is MiddlewareCheckOutcome.RedirectTo -> {
            finalResult = MiddlewareResult.Redirect(outcome.location)
            break
          }
        }
      }
    }
    finalResult
  }
}

data class NextRouterOptions(
  val initialEntries: List<String> = listOf("/"),
  val routes: List<RouteDefinition> = emptyList(),
  val basePath: String = "",
  val signInPath: String? = DEFAULT_SIGN_IN_PATH,
)

private val NEXT_OPT_CATCH_ALL = Regex("""^\[\[\.\.\.([A-Za-z0-9_-]+)]]$""")
private val NEXT_CATCH_ALL = Regex("""^\[\.\.\.([A-Za-z0-9_-]+)]$""")
private val NEXT_DYNAMIC = Regex("""^\[([A-Za-z0-9_-]+)]$""")

class NextRouterAdapter(
  val options: NextRouterOptions = NextRouterOptions(),
) : AppRouter {
  private val normalizedBasePath: String =
    options.basePath.trimEnd('/').let {
      if (it.isEmpty() || it == "/") {
        ""
      } else if (it.startsWith('/')) {
        it
      } else {
        "/$it"
      }
    }

  val router: Navigation =
    Navigation(
      entries = options.initialEntries.map { stripBasePath(it) },
      routes = options.routes,
      basePath = normalizedBasePath,
    )

  private var refreshes: Int = 0
  private val refreshListeners = mutableListOf<(RouteLocation) -> Unit>()

  val refreshCount: Int get() = refreshes

  private fun stripBasePath(rawPath: String): String {
    if (normalizedBasePath.isEmpty()) return rawPath
    if (rawPath == normalizedBasePath) return "/"
    if (rawPath.startsWith("$normalizedBasePath/")) return rawPath.removePrefix(normalizedBasePath)
    if (rawPath.startsWith("$normalizedBasePath?") || rawPath.startsWith("$normalizedBasePath#")) {
      return "/" + rawPath.removePrefix(normalizedBasePath)
    }
    return rawPath
  }

  override val location: StateFlow<RouteLocation> get() = router.location

  override fun getLocation(): RouteLocation = router.getLocation()

  override fun getParams(): Map<String, String> = router.getParams()

  /**
   * Matches Next.js file-system route patterns including `[id]`, `[...slug]`, and `[[...slug]]`
   * against [pathname], returning multi-segment catch-all arrays.
   */
  fun matchNextParams(
    pattern: String,
    pathname: String = getLocation().pathname,
  ): Map<String, List<String>>? {
    val cleanPattern = pattern.trim('/')
    val cleanPath = stripBasePath(pathname).trim('/')
    val patternSegments = if (cleanPattern.isEmpty()) emptyList() else cleanPattern.split('/')
    val pathSegments = if (cleanPath.isEmpty()) emptyList() else cleanPath.split('/')
    val out = linkedMapOf<String, List<String>>()

    var pIdx = 0
    var uIdx = 0
    while (pIdx < patternSegments.size) {
      val seg = patternSegments[pIdx]
      val optCatchAll = NEXT_OPT_CATCH_ALL.matchEntire(seg)
      if (optCatchAll != null) {
        val key = optCatchAll.groupValues[1]
        out[key] = pathSegments.drop(uIdx).map { decodeUrlSegmentSafe(it) }
        return out
      }
      val catchAll = NEXT_CATCH_ALL.matchEntire(seg)
      if (catchAll != null) {
        if (uIdx >= pathSegments.size) return null
        val key = catchAll.groupValues[1]
        out[key] = pathSegments.drop(uIdx).map { decodeUrlSegmentSafe(it) }
        return out
      }
      if (uIdx >= pathSegments.size) return null
      val dyn = NEXT_DYNAMIC.matchEntire(seg)
      if (dyn != null) {
        out[dyn.groupValues[1]] = listOf(decodeUrlSegmentSafe(pathSegments[uIdx]))
      } else if (seg != pathSegments[uIdx]) {
        return null
      }
      pIdx++
      uIdx++
    }
    return if (uIdx == pathSegments.size) out else null
  }

  /** Refreshes the active Next route while preserving the current location's `key` and `state`. */
  fun refresh(): RouteLocation {
    refreshes++
    val preserved = router.getLocation()
    refreshListeners.toList().forEach { it(preserved) }
    return preserved
  }

  fun onRefresh(listener: (RouteLocation) -> Unit): () -> Unit {
    refreshListeners += listener
    return { refreshListeners.remove(listener) }
  }

  override fun getQuery(): RouteQuery = router.getQuery()

  override fun getQueryParam(key: String): String? = router.getQueryParam(key)

  override fun getHash(): String = router.getHash()

  override fun isActive(
    path: String,
    exact: Boolean,
  ): Boolean = router.isActive(stripBasePath(path), exact)

  override fun createHref(path: String): String = router.createHref(stripBasePath(path))

  override fun generatePath(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
  ): String = router.generatePath(name, params, query)

  override suspend fun navigate(
    path: String,
    options: NavigateOptions,
  ): Boolean = router.navigate(stripBasePath(path), options)

  override suspend fun navigateTo(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
    options: NavigateOptions,
  ): Boolean = router.navigateTo(name, params, query, options)

  override fun go(delta: Int) = router.go(delta)

  override fun back() = router.back()

  override fun forward() = router.forward()

  override fun subscribe(listener: RouteListener): () -> Unit = router.subscribe(listener)

  override fun addGuard(guard: RouteGuard): () -> Unit = router.addGuard(guard)

  fun attachSignedOutRedirect(
    scope: CoroutineScope,
    httpClient: AppHttpClient,
    authStatusProvider: () -> AuthStatus,
  ): () -> Unit {
    val targetSignIn = options.signInPath ?: return {}
    return redirectSignedOutRejections(scope, router, httpClient, authStatusProvider, targetSignIn)
  }

  override fun destroy() {
    refreshListeners.clear()
    router.destroy()
  }
}

// ============================================================================
// 36. @molecule/app-routing-react-navigation
// ============================================================================

data class NavigationThemeColors(
  val primary: String,
  val background: String,
  val card: String,
  val text: String,
  val border: String,
  val notification: String,
)

data class ReactNavigationTheme(
  val dark: Boolean,
  val colors: NavigationThemeColors,
)

fun toNavigationTheme(theme: AppTheme): ReactNavigationTheme =
  ReactNavigationTheme(
    dark = theme.mode == ThemeMode.Dark,
    colors =
      NavigationThemeColors(
        primary = theme.colors.primary,
        background = theme.colors.background,
        card = theme.colors.surface,
        text = theme.colors.text,
        border = theme.colors.border,
        notification = theme.colors.error,
      ),
  )

data class ResolvedScreen(
  val screen: String,
  val params: Map<String, String> = emptyMap(),
)

fun resolveScreenFromPath(
  path: String,
  screens: Map<String, String>,
): ResolvedScreen? {
  val cleanPath = path.substringBefore('?').substringBefore('#')
  for ((screenName, pattern) in screens) {
    val normalized = if (pattern.startsWith('/')) pattern else "/$pattern"
    val match = matchRoute(normalized, cleanPath, end = true)
    if (match != null) {
      return ResolvedScreen(screen = screenName, params = match.params)
    }
  }
  return null
}

fun resolvePathFromScreen(
  screen: String,
  params: Map<String, String> = emptyMap(),
  screens: Map<String, String> = emptyMap(),
): String {
  val rawPattern = screens[screen] ?: return "/$screen"
  val normalized = if (rawPattern.startsWith('/')) rawPattern else "/$rawPattern"
  return Regex(""":([A-Za-z0-9_-]+)""").replace(normalized) { m ->
    val paramName = m.groupValues[1]
    val value =
      params[paramName]
        ?: throw I18nError(
          "routing.error.missingParam",
          "Missing param \"$paramName\" for path \"$normalized\"",
          mapOf("name" to paramName, "pattern" to normalized),
        )
    value.encodeURLParameter()
  }
}

data class RnNavigatorStack(
  val keys: List<String?>,
  val focusedIndex: Int,
)

data class RnNavigationSnapshot(
  val focusedKey: String?,
  val stacks: List<RnNavigatorStack>,
  val routeKeys: Set<String>,
)

fun classifyReactNavigationAction(
  previous: RnNavigationSnapshot?,
  next: RnNavigationSnapshot,
): NavigationAction {
  if (previous == null) return NavigationAction.Push
  if (next.focusedKey != null && next.focusedKey in previous.routeKeys) {
    return NavigationAction.Pop
  }
  val depth = minOf(previous.stacks.size, next.stacks.size)
  var changedLevel: Int? = null
  for (i in 0 until depth) {
    val a = previous.stacks[i]
    val b = next.stacks[i]
    if (a.focusedIndex != b.focusedIndex || a.keys != b.keys) {
      changedLevel = i
      break
    }
  }
  if (changedLevel != null && changedLevel < previous.stacks.size && changedLevel < next.stacks.size) {
    val prevStack = previous.stacks[changedLevel]
    val nextStack = next.stacks[changedLevel]
    if (prevStack.keys.size == nextStack.keys.size && prevStack.focusedIndex == nextStack.focusedIndex) {
      val sameOtherSlots =
        prevStack.keys.indices.all { idx ->
          idx == nextStack.focusedIndex || prevStack.keys[idx] == nextStack.keys[idx]
        }
      if (sameOtherSlots) {
        return NavigationAction.Replace
      }
    }
  }
  return NavigationAction.Push
}

class ReactNavigationAdapter(
  val screens: Map<String, String> = emptyMap(),
  initialEntries: List<String> = listOf("/"),
  routes: List<RouteDefinition> = emptyList(),
  var hasNavigationRef: Boolean = true,
) : AppRouter {
  val router: Navigation = Navigation(entries = initialEntries, routes = routes)
  private val current = MutableStateFlow(router.getLocation())
  private val listeners = mutableSetOf<RouteListener>()
  private var lastSnapshot: RnNavigationSnapshot? = null
  private var lastAction: NavigationAction? = null

  val lastClassifiedAction: NavigationAction? get() = lastAction

  init {
    router.subscribe { loc, action ->
      current.value = loc
      lastAction = action
      listeners.toList().forEach { it(loc, action) }
    }
  }

  private fun requireNavigationRef() {
    if (!hasNavigationRef) {
      throw I18nError(
        "routing.error.noNavigationRef",
        "Navigation container ref is not initialized.",
      )
    }
  }

  override val location: StateFlow<RouteLocation> = current.asStateFlow()

  override fun getLocation(): RouteLocation = current.value

  override fun getParams(): Map<String, String> {
    val resolved = resolveScreenFromPath(current.value.pathname, screens)
    return resolved?.params ?: router.getParams()
  }

  override fun getQuery(): RouteQuery = current.value.query

  override fun getQueryParam(key: String): String? = current.value.query[key]?.firstOrNull()

  override fun getHash(): String = current.value.hash

  override fun isActive(
    path: String,
    exact: Boolean,
  ): Boolean = matchRoute(path, current.value.pathname, end = exact) != null

  override fun createHref(path: String): String = router.createHref(path)

  override fun generatePath(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
  ): String {
    if (name in screens) {
      return resolvePathFromScreen(name, params, screens) + stringifyQuery(query)
    }
    return router.generatePath(name, params, query)
  }

  override suspend fun navigate(
    path: String,
    options: NavigateOptions,
  ): Boolean {
    requireNavigationRef()
    return router.navigate(path, options)
  }

  override suspend fun navigateTo(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
    options: NavigateOptions,
  ): Boolean {
    requireNavigationRef()
    return navigate(generatePath(name, params, query), options)
  }

  override fun go(delta: Int) {
    requireNavigationRef()
    if (delta < 0) {
      repeat(-delta) { router.back() }
    }
  }

  override fun back() {
    requireNavigationRef()
    router.back()
  }

  /** React Navigation stacks have no forward history — intentional no-op. */
  override fun forward() = Unit

  /** Classifies a React Navigation state snapshot into Push/Replace/Pop and notifies subscribers. */
  fun applyStateSnapshot(
    snapshot: RnNavigationSnapshot,
    pathname: String,
    state: Any? = null,
  ): NavigationAction {
    val action = classifyReactNavigationAction(lastSnapshot, snapshot)
    lastSnapshot = snapshot
    lastAction = action
    val nextLoc =
      parseLocation(pathname, state).copy(
        key = snapshot.focusedKey ?: generateLocationKey(),
      )
    current.value = nextLoc
    listeners.toList().forEach { it(nextLoc, action) }
    return action
  }

  override fun subscribe(listener: RouteListener): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun addGuard(guard: RouteGuard): () -> Unit = router.addGuard(guard)

  override fun destroy() {
    listeners.clear()
    router.destroy()
  }
}

// ============================================================================
// 37. @molecule/app-routing-angular-router
// ============================================================================

const val ANGULAR_MOLECULE_KEY = "__moleculeKey"

fun stripAngularHistoryState(state: Map<String, Any?>?): Map<String, Any?>? {
  if (state == null) return null
  val cleaned =
    state.filterKeys { key ->
      key != "navigationId" && key != ANGULAR_MOLECULE_KEY && !key.startsWith("\u0275")
    }
  return cleaned.ifEmpty { null }
}

fun stampAngularHistoryState(
  state: Any?,
  key: String,
): Map<String, Any?> {
  val base = toHistoryStateRecord(state)?.toMutableMap() ?: linkedMapOf()
  base[ANGULAR_MOLECULE_KEY] = key
  return base
}

class AngularRouterAdapter(
  initialEntries: List<String> = listOf("/"),
  routes: List<RouteDefinition> = emptyList(),
  basePath: String = "",
  val onSameUrlNavigationReload: Boolean = true,
  val signInPath: String? = DEFAULT_SIGN_IN_PATH,
) : AppRouter {
  val router: Navigation = Navigation(entries = initialEntries, routes = routes, basePath = basePath)
  private val listeners = mutableSetOf<RouteListener>()
  private var lastRawHistoryState: Map<String, Any?> = stampAngularHistoryState(null, router.getLocation().key)
  private var reloads: Int = 0

  val rawHistoryState: Map<String, Any?> get() = lastRawHistoryState
  val reloadCount: Int get() = reloads

  init {
    router.subscribe { loc, action ->
      val cleanState = normalizeAngularState(loc.state)
      lastRawHistoryState = stampAngularHistoryState(cleanState, loc.key)
      val sanitizedLoc = loc.copy(state = cleanState)
      listeners.toList().forEach { it(sanitizedLoc, action) }
    }
  }

  private fun normalizeAngularState(raw: Any?): Any? {
    if (raw !is Map<*, *>) return raw
    @Suppress("UNCHECKED_CAST")
    val stripped = stripAngularHistoryState(raw as Map<String, Any?>) ?: return null
    return fromHistoryStateRecord(stripped)
  }

  override val location: StateFlow<RouteLocation> get() = router.location

  override fun getLocation(): RouteLocation {
    val loc = router.getLocation()
    return loc.copy(state = normalizeAngularState(loc.state))
  }

  override fun getParams(): Map<String, String> = router.getParams()

  override fun getQuery(): RouteQuery = router.getQuery()

  override fun getQueryParam(key: String): String? = router.getQueryParam(key)

  override fun getHash(): String = router.getHash()

  override fun isActive(
    path: String,
    exact: Boolean,
  ): Boolean = router.isActive(path, exact)

  override fun createHref(path: String): String = router.createHref(path)

  override fun generatePath(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
  ): String = router.generatePath(name, params, query)

  override suspend fun navigate(
    path: String,
    options: NavigateOptions,
  ): Boolean {
    val cleanState = normalizeAngularState(options.state)
    val sameUrl = parseLocation(path, basePathname = router.getLocation().pathname).url == router.getLocation().url
    val moved = router.navigate(path, options.copy(state = cleanState))
    if (moved && sameUrl && onSameUrlNavigationReload) {
      reloads++
    }
    return moved
  }

  override suspend fun navigateTo(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
    options: NavigateOptions,
  ): Boolean = navigate(generatePath(name, params, query), options)

  /** Simulates an Angular popstate NavigationStart -> NavigationEnd cycle with raw browser state. */
  fun simulatePopState(
    pathname: String,
    rawBrowserState: Map<String, Any?>? = null,
  ): RouteLocation {
    val stampedKey = rawBrowserState?.get(ANGULAR_MOLECULE_KEY) as? String ?: generateLocationKey()
    val cleanState = normalizeAngularState(rawBrowserState)
    lastRawHistoryState = stampAngularHistoryState(cleanState, stampedKey)
    val nextLoc = parseLocation(pathname, cleanState).copy(key = stampedKey)
    listeners.toList().forEach { it(nextLoc, NavigationAction.Pop) }
    return nextLoc
  }

  override fun go(delta: Int) = router.go(delta)

  override fun back() = router.back()

  override fun forward() = router.forward()

  override fun subscribe(listener: RouteListener): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun addGuard(guard: RouteGuard): () -> Unit = router.addGuard(guard)

  fun attachSignedOutRedirect(
    scope: CoroutineScope,
    httpClient: AppHttpClient,
    authStatusProvider: () -> AuthStatus,
  ): () -> Unit {
    val targetSignIn = signInPath ?: return {}
    return redirectSignedOutRejections(scope, router, httpClient, authStatusProvider, targetSignIn)
  }

  override fun destroy() {
    listeners.clear()
    router.destroy()
  }
}

// ============================================================================
// 38. @molecule/app-routing-vue-router
// ============================================================================

class VueRouterAdapter(
  initialEntries: List<String> = listOf("/"),
  routes: List<RouteDefinition> = emptyList(),
  basePath: String = "",
  hashMode: Boolean = false,
  val signInPath: String? = DEFAULT_SIGN_IN_PATH,
) : AppRouter {
  val router: Navigation =
    Navigation(
      entries = initialEntries,
      routes = routes,
      basePath = basePath,
      hashMode = hashMode,
    )

  override val location: StateFlow<RouteLocation> get() = router.location

  override fun getLocation(): RouteLocation = router.getLocation()

  override fun getParams(): Map<String, String> = router.getParams()

  override fun getQuery(): RouteQuery = router.getQuery()

  override fun getQueryParam(key: String): String? = router.getQueryParam(key)

  override fun getHash(): String = router.getHash()

  override fun isActive(
    path: String,
    exact: Boolean,
  ): Boolean = router.isActive(path, exact)

  override fun createHref(path: String): String = router.createHref(path)

  override fun generatePath(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
  ): String = router.generatePath(name, params, query)

  override suspend fun navigate(
    path: String,
    options: NavigateOptions,
  ): Boolean = router.navigate(path, options)

  override suspend fun navigateTo(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
    options: NavigateOptions,
  ): Boolean = router.navigateTo(name, params, query, options)

  override fun go(delta: Int) = router.go(delta)

  override fun back() = router.back()

  override fun forward() = router.forward()

  override fun subscribe(listener: RouteListener): () -> Unit = router.subscribe(listener)

  override fun addGuard(guard: RouteGuard): () -> Unit = router.addGuard(guard)

  fun registerRoutes(routes: List<RouteDefinition>) = router.registerRoutes(routes)

  fun getRoutes(): List<RouteDefinition> = router.getRoutes()

  fun currentRouteMeta(): Map<String, Any?> {
    val pathname = router.getLocation().pathname
    for (def in router.getRoutes()) {
      val match = matchRoute(def.path, pathname, end = def.exact)
      if (match != null && (!def.exact || match.exact)) {
        return def.meta
      }
    }
    return emptyMap()
  }

  fun attachSignedOutRedirect(
    scope: CoroutineScope,
    httpClient: AppHttpClient,
    authStatusProvider: () -> AuthStatus,
  ): () -> Unit {
    val targetSignIn = signInPath ?: return {}
    return redirectSignedOutRejections(scope, router, httpClient, authStatusProvider, targetSignIn)
  }

  override fun destroy() = router.destroy()
}

// ============================================================================
// 39. @molecule/app-routing-solid-router
// ============================================================================

fun stripSolidHistoryState(state: Map<String, Any?>?): Map<String, Any?>? {
  if (state == null) return null
  val cleaned = state.filterKeys { it != "_depth" }
  return cleaned.ifEmpty { null }
}

private fun decodeUrlSegmentSafe(raw: String): String =
  try {
    raw.decodeURLPart()
  } catch (_: IllegalArgumentException) {
    raw
  }

class SolidRouterAdapter(
  initialEntries: List<String> = listOf("/"),
  routes: List<RouteDefinition> = emptyList(),
  basePath: String = "",
  hashMode: Boolean = false,
  val signInPath: String? = DEFAULT_SIGN_IN_PATH,
) : AppRouter {
  val router: Navigation =
    Navigation(
      entries = initialEntries,
      routes = routes,
      basePath = basePath,
      hashMode = hashMode,
    )

  private var pendingEntryKey: String? = null
  private var pendingEntryState: Any? = null
  private val listeners = mutableSetOf<RouteListener>()

  val pendingKey: String? get() = pendingEntryKey
  val pendingState: Any? get() = pendingEntryState

  init {
    router.subscribe { loc, action ->
      val effectiveKey = pendingEntryKey ?: loc.key
      val effectiveState = normalizeSolidState(pendingEntryState ?: loc.state)
      pendingEntryKey = null
      pendingEntryState = null
      val resolvedLoc = loc.copy(key = effectiveKey, state = effectiveState)
      listeners.toList().forEach { it(resolvedLoc, action) }
    }
  }

  private fun normalizeSolidState(raw: Any?): Any? {
    if (raw !is Map<*, *>) return raw
    @Suppress("UNCHECKED_CAST")
    val stripped = stripSolidHistoryState(raw as Map<String, Any?>) ?: return null
    return fromHistoryStateRecord(stripped)
  }

  /** Stages a pending entry key and state before commit (Solid's async transition pattern). */
  fun stagePendingEntry(
    key: String,
    state: Any? = null,
  ) {
    pendingEntryKey = key
    pendingEntryState = normalizeSolidState(state)
  }

  override val location: StateFlow<RouteLocation> get() = router.location

  override fun getLocation(): RouteLocation {
    val loc = router.getLocation()
    return loc.copy(state = normalizeSolidState(loc.state))
  }

  override fun getParams(): Map<String, String> = router.getParams().mapValues { (_, v) -> decodeUrlSegmentSafe(v) }

  /** Decodes raw percent-encoded URL params from a matched pattern. */
  fun decodeRawParams(rawParams: Map<String, String>): Map<String, String> = rawParams.mapValues { (_, v) -> decodeUrlSegmentSafe(v) }

  override fun getQuery(): RouteQuery = router.getQuery()

  override fun getQueryParam(key: String): String? = router.getQueryParam(key)

  override fun getHash(): String = router.getHash()

  override fun isActive(
    path: String,
    exact: Boolean,
  ): Boolean = router.isActive(path, exact)

  override fun createHref(path: String): String = router.createHref(path)

  override fun generatePath(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
  ): String = router.generatePath(name, params, query)

  override suspend fun navigate(
    path: String,
    options: NavigateOptions,
  ): Boolean {
    val cleanState = normalizeSolidState(options.state)
    return router.navigate(path, options.copy(state = cleanState))
  }

  override suspend fun navigateTo(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
    options: NavigateOptions,
  ): Boolean = navigate(generatePath(name, params, query), options)

  override fun go(delta: Int) = router.go(delta)

  override fun back() = router.back()

  override fun forward() = router.forward()

  override fun subscribe(listener: RouteListener): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun addGuard(guard: RouteGuard): () -> Unit = router.addGuard(guard)

  fun attachSignedOutRedirect(
    scope: CoroutineScope,
    httpClient: AppHttpClient,
    authStatusProvider: () -> AuthStatus,
  ): () -> Unit {
    val targetSignIn = signInPath ?: return {}
    return redirectSignedOutRejections(scope, router, httpClient, authStatusProvider, targetSignIn)
  }

  override fun destroy() {
    pendingEntryKey = null
    pendingEntryState = null
    listeners.clear()
    router.destroy()
  }
}

// ============================================================================
// 40. @molecule/app-routing-sveltekit
// ============================================================================

data class SvelteKitMetadata(
  val historyIndex: Int = 0,
  val navigationIndex: Int = 0,
)

fun stripSvelteKitState(state: Map<String, Any?>?): Map<String, Any?>? {
  if (state == null) return null
  val cleaned = state.filterKeys { !it.startsWith("sveltekit:") }
  return cleaned.ifEmpty { null }
}

fun readSvelteKitMetadata(state: Map<String, Any?>?): SvelteKitMetadata? {
  val meta = state?.get("sveltekit:metadata") as? Map<*, *> ?: return null
  val historyIdx = (meta["historyIndex"] as? Number)?.toInt() ?: 0
  val navIdx = (meta["navigationIndex"] as? Number)?.toInt() ?: 0
  return SvelteKitMetadata(historyIndex = historyIdx, navigationIndex = navIdx)
}

class SvelteKitRouterAdapter(
  initialEntries: List<String> = listOf("/"),
  routes: List<RouteDefinition> = emptyList(),
  basePath: String = "",
  val hashRouting: Boolean = false,
  val isServer: Boolean = false,
  val signInPath: String? = DEFAULT_SIGN_IN_PATH,
) : AppRouter {
  val router: Navigation =
    Navigation(
      entries = initialEntries,
      routes = routes,
      basePath = basePath,
      hashMode = hashRouting,
    )

  private val listeners = mutableSetOf<RouteListener>()
  private var latestMetadata: SvelteKitMetadata? = null

  val lastMetadata: SvelteKitMetadata? get() = latestMetadata

  init {
    router.subscribe { loc, action ->
      extractMetadataIfPresent(loc.state)
      val cleanLoc = loc.copy(state = normalizeSvelteKitState(loc.state))
      listeners.toList().forEach { it(cleanLoc, action) }
    }
  }

  private fun extractMetadataIfPresent(raw: Any?) {
    if (raw !is Map<*, *>) return
    @Suppress("UNCHECKED_CAST")
    val meta = readSvelteKitMetadata(raw as Map<String, Any?>)
    if (meta != null) {
      latestMetadata = meta
    }
  }

  private fun normalizeSvelteKitState(raw: Any?): Any? {
    if (raw !is Map<*, *>) return raw
    @Suppress("UNCHECKED_CAST")
    val stripped = stripSvelteKitState(raw as Map<String, Any?>) ?: return null
    return fromHistoryStateRecord(stripped)
  }

  override val location: StateFlow<RouteLocation> get() = router.location

  override fun getLocation(): RouteLocation {
    val loc = router.getLocation()
    return loc.copy(state = normalizeSvelteKitState(loc.state))
  }

  override fun getParams(): Map<String, String> = router.getParams()

  override fun getQuery(): RouteQuery = router.getQuery()

  override fun getQueryParam(key: String): String? = router.getQueryParam(key)

  override fun getHash(): String = router.getHash()

  override fun isActive(
    path: String,
    exact: Boolean,
  ): Boolean = router.isActive(path, exact)

  override fun createHref(path: String): String = router.createHref(path)

  override fun generatePath(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
  ): String = router.generatePath(name, params, query)

  override suspend fun navigate(
    path: String,
    options: NavigateOptions,
  ): Boolean {
    extractMetadataIfPresent(options.state)
    val cleanState = normalizeSvelteKitState(options.state)
    return router.navigate(path, options.copy(state = cleanState))
  }

  override suspend fun navigateTo(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
    options: NavigateOptions,
  ): Boolean = navigate(generatePath(name, params, query), options)

  /**
   * Processes a SvelteKit `afterNavigate` event: skips `"enter"` initial hydration events,
   * extracts `sveltekit:metadata`, strips `sveltekit:*` keys, and emits the mapped action.
   */
  suspend fun handleKitNavigation(
    type: String,
    pathname: String,
    rawState: Map<String, Any?>? = null,
    replace: Boolean = false,
  ): Boolean {
    if (type == "enter") return false
    extractMetadataIfPresent(rawState)
    val cleanState = normalizeSvelteKitState(rawState)
    if (type == "popstate") {
      val loc = parseLocation(pathname, cleanState)
      listeners.toList().forEach { it(loc, NavigationAction.Pop) }
      return true
    }
    return router.navigate(pathname, NavigateOptions(replace = replace, state = cleanState))
  }

  override fun go(delta: Int) {
    if (isServer) {
      throw I18nError(
        "routing.error.ssrNavigation",
        "Cannot call go() during server-side rendering.",
      )
    }
    router.go(delta)
  }

  override fun back() = go(-1)

  override fun forward() = go(1)

  override fun subscribe(listener: RouteListener): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun addGuard(guard: RouteGuard): () -> Unit = router.addGuard(guard)

  /** Guarded to browser-only: returns a no-op unsubscribe during SSR (`isServer == true`). */
  fun attachSignedOutRedirect(
    scope: CoroutineScope,
    httpClient: AppHttpClient,
    authStatusProvider: () -> AuthStatus,
  ): () -> Unit {
    if (isServer) return {}
    val targetSignIn = signInPath ?: return {}
    return redirectSignedOutRejections(scope, router, httpClient, authStatusProvider, targetSignIn)
  }

  override fun destroy() {
    listeners.clear()
    router.destroy()
  }
}
