package dev.molecule

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

// --- 1. History State Helpers (history-state.ts) ---

const val HISTORY_STATE_VALUE_KEY = "__molStateValue"

fun toHistoryStateRecord(value: Any?): Map<String, Any?>? {
  if (value == null) return null
  @Suppress("UNCHECKED_CAST")
  if (value is Map<*, *>) return value as Map<String, Any?>
  return mapOf(HISTORY_STATE_VALUE_KEY to value)
}

fun fromHistoryStateRecord(record: Any?): Any? {
  if (record !is Map<*, *>) return record
  if (record.keys == setOf(HISTORY_STATE_VALUE_KEY)) return record[HISTORY_STATE_VALUE_KEY]
  return record
}

// --- 2. Consumed Search Param (consumed-search-param.ts) ---

class ConsumedSearchParam(
  private val router: Navigation,
  private val paramName: String,
) {
  private val valuesByEntry = mutableMapOf<String, String>()
  private val listeners = mutableListOf<(String?) -> Unit>()
  private var lastValue: String? = null
  private var routerUnsub: (() -> Unit)? = null

  fun get(): String? {
    val loc = router.getLocation()
    return loc.query[paramName]?.firstOrNull() ?: valuesByEntry[loc.key]
  }

  fun set(value: String?) {
    val key = router.getLocation().key
    if (value == null) valuesByEntry.remove(key) else valuesByEntry[key] = value
    notifyIfChanged(value)
  }

  fun subscribe(listener: (String?) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  suspend fun consumeCurrent() {
    val loc = router.getLocation()
    val found = loc.query[paramName]?.firstOrNull()
    if (found != null) {
      val nextQuery = loc.query.toMutableMap().apply { remove(paramName) }
      val nextUrl = loc.pathname + stringifyQuery(nextQuery) + loc.hash
      router.navigate(nextUrl, NavigateOptions(replace = true, state = loc.state))
      val newKey = router.getLocation().key
      valuesByEntry[newKey] = found
      notifyIfChanged(found)
    } else {
      notifyIfChanged(valuesByEntry[loc.key])
    }
  }

  fun connect(scope: CoroutineScope): () -> Unit {
    scope.launch { consumeCurrent() }
    routerUnsub?.invoke()
    routerUnsub =
      router.subscribe { loc, _ ->
        val found = loc.query[paramName]?.firstOrNull()
        if (found != null) {
          scope.launch { consumeCurrent() }
        } else {
          notifyIfChanged(valuesByEntry[loc.key])
        }
      }
    return {
      routerUnsub?.invoke()
      routerUnsub = null
    }
  }

  private fun notifyIfChanged(next: String?) {
    if (next != lastValue) {
      lastValue = next
      listeners.toList().forEach { it(next) }
    }
  }
}

fun createConsumedSearchParam(
  router: Navigation,
  name: String,
): ConsumedSearchParam = ConsumedSearchParam(router, name)

// --- 3. List Route Resolver (list-route.ts) ---

data class ListRouteView(
  val id: String,
  val path: String,
  val query: Map<String, String> = emptyMap(),
  val requiresAuth: Boolean = false,
)

data class ListRouteConfig(
  val views: List<ListRouteView>,
  val defaultViewId: String = views.first().id,
  val pageParam: String = "page",
  val filterParams: Set<String> = emptySet(),
  val defaultFilters: Map<String, String> = emptyMap(),
  val signInPath: String = DEFAULT_SIGN_IN_PATH,
)

data class ResolvedListRoute(
  val viewId: String,
  val page: Int,
  val filters: Map<String, String>,
  val requiresAuth: Boolean,
  val ready: Boolean,
  val redirectTo: String?,
)

fun readPage(
  query: RouteQuery,
  pageParam: String = "page",
): Int = query[pageParam]?.firstOrNull()?.toIntOrNull()?.takeIf { it >= 1 } ?: 1

fun resolveListRoute(
  location: RouteLocation,
  config: ListRouteConfig,
  authStatus: AuthStatus = AuthStatus.Authenticated,
): ResolvedListRoute {
  val q = location.query.mapValues { it.value.firstOrNull().orEmpty() }
  val matching =
    config.views
      .filter { v ->
        matchRoute(v.path, location.pathname, end = true) != null &&
          v.query.all { (k, expected) -> q[k] == expected }
      }.sortedByDescending { it.query.size }
  val selected = matching.firstOrNull() ?: config.views.first { it.id == config.defaultViewId }
  val page = readPage(location.query, config.pageParam)
  val filters =
    buildMap {
      putAll(config.defaultFilters)
      for (key in config.filterParams) {
        val v = q[key]
        if (!v.isNullOrEmpty()) put(key, v)
      }
    }
  val redirectTo = listRouteRedirect(selected, location, authStatus, config.signInPath)
  val ready = !selected.requiresAuth || authStatus == AuthStatus.Authenticated
  return ResolvedListRoute(
    viewId = selected.id,
    page = page,
    filters = filters,
    requiresAuth = selected.requiresAuth,
    ready = ready,
    redirectTo = redirectTo,
  )
}

fun listRouteRedirect(
  view: ListRouteView,
  location: RouteLocation,
  authStatus: AuthStatus,
  signInPath: String = DEFAULT_SIGN_IN_PATH,
): String? {
  if (!view.requiresAuth) return null
  if (authStatus == AuthStatus.Unauthenticated) {
    val from = location.url
    return if (isSignInPathname(location.pathname, signInPath)) null else "$signInPath?from=$from"
  }
  return null
}

fun buildListRouteHref(
  config: ListRouteConfig,
  viewId: String,
  page: Int = 1,
  filters: Map<String, String> = emptyMap(),
): String {
  val view = config.views.first { it.id == viewId }
  val query = linkedMapOf<String, List<String>>()
  for ((k, v) in view.query) query[k] = listOf(v)
  for ((k, v) in filters) {
    if (v.isNotEmpty() && config.defaultFilters[k] != v) {
      query[k] = listOf(v)
    }
  }
  if (page > 1) query[config.pageParam] = listOf(page.toString())
  return view.path + stringifyQuery(query)
}

// --- 4. Sign-In Required Redirect (sign-in-required.ts) ---

const val DEFAULT_SIGN_IN_PATH = "/login"

fun isSignInPathname(
  pathname: String,
  signInPath: String = DEFAULT_SIGN_IN_PATH,
): Boolean {
  val normPath = pathname.trimEnd('/').ifEmpty { "/" }
  val normSignIn = signInPath.trimEnd('/').ifEmpty { "/" }
  return normPath.equals(normSignIn, ignoreCase = true)
}

fun watchSignedOutRejection(
  httpClient: AppHttpClient,
  authStatusProvider: () -> AuthStatus,
  currentLocationProvider: () -> RouteLocation,
  signInPath: String = DEFAULT_SIGN_IN_PATH,
  onRedirect: (targetPath: String, fromUrl: String) -> Unit,
): () -> Unit {
  var lastRedirectedLocationKey: String? = null
  return httpClient.onAuthError { event ->
    if (!event.method.equals("GET", ignoreCase = true)) return@onAuthError
    if (event.sentCredentials) return@onAuthError
    val status = authStatusProvider()
    if (status != AuthStatus.Unauthenticated) return@onAuthError
    val loc = currentLocationProvider()
    if (isSignInPathname(loc.pathname, signInPath)) return@onAuthError
    if (lastRedirectedLocationKey == loc.key) return@onAuthError
    lastRedirectedLocationKey = loc.key
    onRedirect(signInPath, loc.url)
  }
}

fun redirectSignedOutRejections(
  scope: CoroutineScope,
  router: Navigation,
  httpClient: AppHttpClient,
  authStatusProvider: () -> AuthStatus,
  signInPath: String = DEFAULT_SIGN_IN_PATH,
): () -> Unit =
  watchSignedOutRejection(
    httpClient = httpClient,
    authStatusProvider = authStatusProvider,
    currentLocationProvider = { router.getLocation() },
    signInPath = signInPath,
  ) { target, from ->
    scope.launch {
      router.navigate(target, NavigateOptions(replace = true, state = mapOf("from" to from)))
    }
  }

// --- 5. Router Link Helpers (link.ts) ---

fun resolveLinkPath(
  to: String,
  currentLocation: RouteLocation,
): String =
  when {
    to.startsWith("?") -> currentLocation.pathname + to
    to.startsWith("#") -> currentLocation.pathname + to
    to.startsWith("/") -> to
    else -> currentLocation.pathname.trimEnd('/') + "/" + to
  }

fun routerLinkHref(
  router: Navigation,
  to: String,
): String = router.createHref(to)

fun isRouterLinkClick(
  event: AnchorClickEvent,
  currentOrigin: String? = null,
): Boolean {
  if (event.defaultPrevented) return false
  if (event.button != 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
  if (!event.target.isNullOrBlank() && event.target != "_self") return false
  return isInternalUrl(event.href, currentOrigin)
}

suspend fun followRouterLink(
  router: Navigation,
  to: String,
  options: NavigateOptions = NavigateOptions(),
): Boolean {
  val current = router.getLocation()
  val resolved = resolveLinkPath(to, current)
  val sameLocation = resolved == current.url
  return router.navigate(to, options.copy(replace = options.replace || sameLocation))
}
