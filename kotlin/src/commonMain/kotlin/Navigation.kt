package dev.molecule
import io.ktor.http.decodeURLPart
import io.ktor.http.decodeURLQueryComponent
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

typealias RouteQuery = Map<String, List<String>>

private fun decodeRoute(
  value: String,
  query: Boolean = false,
) = try {
  if (query)value.decodeURLQueryComponent(plusIsSpace = true) else value.decodeURLPart()
} catch (ex: IllegalArgumentException) {
  value
}

fun parseQuery(search: String): RouteQuery {
  val result = linkedMapOf<String, MutableList<String>>()
  for (pair in search.removePrefix("?").split('&')) {
    if (pair.isEmpty())continue
    val name = decodeRoute(pair.substringBefore('='), true)
    result.getOrPut(name) { mutableListOf() }.add(decodeRoute(pair.substringAfter('=', ""), true))
  }
  return result
}

fun stringifyQuery(query: RouteQuery): String {
  val values =
    query.flatMap { (key, items) ->
      items.map { key.encodeURLParameter(spaceToPlus = true) + "=" + it.encodeURLParameter(spaceToPlus = true) }
    }
  return if (values.isEmpty())"" else values.joinToString("&", "?")
}

private var nextLocationKeyCounter = 0L

internal fun generateLocationKey(): String = "loc-${++nextLocationKeyCounter}"

data class RouteLocation(
  val pathname: String,
  val search: String = "",
  val hash: String = "",
  val state: Any? = null,
  val key: String = generateLocationKey(),
) {
  val url get() = pathname + search + hash
  val query get() = parseQuery(search)
}

fun parseLocation(
  path: String,
  state: Any? = null,
  basePathname: String? = null,
): RouteLocation {
  val trimmed = path
  if (trimmed.startsWith("?")) {
    val base = trimmed.substringBefore('#')
    val hash = trimmed.drop(base.length)
    return RouteLocation(basePathname ?: "/", base, hash, state)
  }
  if (trimmed.startsWith("#")) {
    return RouteLocation(basePathname ?: "/", "", trimmed, state)
  }
  val base = trimmed.substringBefore('#')
  val pathname = base.substringBefore('?')
  return RouteLocation(pathname.ifEmpty { basePathname ?: "/" }, base.drop(pathname.length), trimmed.drop(base.length), state)
}

data class RouteDefinition(
  val path: String,
  val name: String? = null,
  val exact: Boolean = true,
  val requiresAuth: Boolean = false,
  val roles: Set<String> = emptySet(),
  val children: List<RouteDefinition> = emptyList(),
  val meta: Map<String, Any?> = emptyMap(),
)

data class RouteMatch(
  val pathname: String,
  val params: Map<String, String>,
  val exact: Boolean,
  val path: String = pathname,
)

private val namedPart = Regex("""^:([A-Za-z0-9_-]+)(\?)?(.*)$""")

fun matchRoute(
  pattern: String,
  pathname: String,
  end: Boolean = true,
  caseSensitive: Boolean = false,
): RouteMatch? {
  val keys = mutableListOf<String>()
  val path = pattern.trim('/')
  val regex =
    buildString {
      append("^")
      if (path.isEmpty())append("/")
      for (part in path.split('/').filter { it.isNotEmpty() }) {
        val param = namedPart.matchEntire(part)
        when {
          part == "*" -> {
            keys.add("*")
            append("(?:/(.*))?")
          }
          param != null -> {
            keys.add(param.groupValues[1])
            val suffix = Regex.escape(param.groupValues[3])
            if (param.groupValues[2].isEmpty()) {
              append("/([^/]+)" + suffix)
            } else if (suffix == Regex.escape("")) {
              append("(?:/([^/]*))?")
            } else {
              append("/([^/]*)" + suffix)
            }
          }
          part.endsWith('?') -> append("(?:/" + Regex.escape(part.dropLast(1)) + ")?")
          else -> append("/" + Regex.escape(part))
        }
      }
      if (end) {
        append("/*$")
      } else if (path.isNotEmpty()) {
        append("(?=/|$)")
      }
    }
  val options = if (caseSensitive)emptySet() else setOf(RegexOption.IGNORE_CASE)
  val match = Regex(regex, options).find(pathname) ?: return null
  val params = mutableMapOf<String, String>()
  keys.forEachIndexed { i, key ->
    val value = match.groupValues[i + 1]
    if (value.isNotEmpty() || key == "*")params[key] = decodeRoute(value)
  }
  return RouteMatch(match.value, params, match.value == pathname, pattern)
}

enum class NavigationAction { Push, Replace, Pop }

sealed interface GuardDecision {
  object Allow : GuardDecision

  object Block : GuardDecision

  data class Redirect(
    val path: String,
    val replace: Boolean? = null,
  ) : GuardDecision
}
typealias RouteGuard = suspend (RouteLocation, RouteLocation) -> GuardDecision
typealias RouteListener = (RouteLocation, NavigationAction) -> Unit

data class NavigateOptions(
  val replace: Boolean = false,
  val state: Any? = null,
  val preserveQuery: Boolean = false,
  val preserveHash: Boolean = false,
)

interface AppRouter {
  val location: kotlinx.coroutines.flow.StateFlow<RouteLocation>

  fun getLocation(): RouteLocation

  fun getParams(): Map<String, String>

  fun getQuery(): RouteQuery

  fun getQueryParam(key: String): String?

  fun getHash(): String

  fun isActive(
    path: String,
    exact: Boolean = false,
  ): Boolean

  fun createHref(path: String): String

  fun generatePath(
    name: String,
    params: Map<String, String> = emptyMap(),
    query: RouteQuery = emptyMap(),
  ): String

  suspend fun navigate(
    path: String,
    options: NavigateOptions = NavigateOptions(),
  ): Boolean

  suspend fun navigateTo(
    name: String,
    params: Map<String, String> = emptyMap(),
    query: RouteQuery = emptyMap(),
    options: NavigateOptions = NavigateOptions(),
  ): Boolean

  fun go(delta: Int)

  fun back()

  fun forward()

  fun subscribe(listener: RouteListener): () -> Unit

  fun addGuard(guard: RouteGuard): () -> Unit

  fun destroy()
}

val navigationKey = Key<Navigation>("routing")

class Navigation(
  entries: List<String> = listOf("/"),
  routes: List<RouteDefinition> = emptyList(),
  private val basePath: String = "",
  private val hashMode: Boolean = false,
) : AppRouter {
  private val history = entries.ifEmpty { listOf("/") }.map { parseLocation(it) }.toMutableList()
  private var index = history.lastIndex
  private val current = MutableStateFlow(history[index])
  override val location = current.asStateFlow()
  private val definitions = mutableListOf<RouteDefinition>()
  private val guards = mutableSetOf<RouteGuard>()
  private val listeners = mutableSetOf<RouteListener>()
  private var generation = 0L
  private var disposed = false

  init {
    registerRoutes(routes)
  }

  override fun getLocation(): RouteLocation = current.value

  override fun getQuery(): RouteQuery = current.value.query

  override fun getHash(): String = current.value.hash

  fun registerRoutes(routes: List<RouteDefinition>) {
    check(!disposed)

    fun flatten(
      parent: String,
      children: List<RouteDefinition>,
    ) {
      for (child in children) {
        val path = if (child.path.startsWith('/'))child.path else parent.trimEnd('/') + "/" + child.path
        definitions.add(child.copy(path = path))
        flatten(path, child.children)
      }
    }
    flatten("", routes)
  }

  fun getRoutes() = definitions.toList()

  override fun getParams(): Map<String, String> {
    val path = current.value.pathname
    for (definition in definitions) {
      val match = matchRoute(definition.path, path, definition.exact)
      if (match != null && (!definition.exact || match.exact)) return match.params
    }
    return emptyMap()
  }

  override fun getQueryParam(key: String) = current.value.query[key]?.firstOrNull()

  override fun isActive(
    path: String,
    exact: Boolean,
  ) = matchRoute(path, current.value.pathname, exact) != null

  override fun createHref(path: String): String {
    val resolved =
      when {
        path.startsWith("?") -> current.value.pathname + path
        path.startsWith("#") -> current.value.pathname + path
        else -> "/" + path.trimStart('/')
      }
    return (if (hashMode) "#" else basePath.trimEnd('/')) + resolved
  }

  override fun generatePath(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
  ): String {
    val route = definitions.first { it.name == name }
    val parts =
      route.path.trim('/').split('/').mapNotNull { part ->
        val param = namedPart.matchEntire(part)
        when {
          part == "*" -> params["*"]?.split('/')?.joinToString("/") { it.encodeURLParameter() }
          param == null -> part.removeSuffix("?")
          else -> {
            val key = param.groupValues[1]
            val value = params[key]
            require(value != null || param.groupValues[2].isNotEmpty()) { "Missing route parameter $key" }
            value?.encodeURLParameter()?.plus(param.groupValues[3])
          }
        }
      }
    return parts.joinToString("/", "/") + stringifyQuery(query)
  }

  override fun subscribe(listener: RouteListener): () -> Unit {
    check(!disposed)
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  override fun addGuard(guard: RouteGuard): () -> Unit {
    check(!disposed)
    guards.add(guard)
    return { guards.remove(guard) }
  }

  private fun publish(action: NavigationAction) {
    val target = history[index]
    current.value = target
    listeners.toList().forEach { it(target, action) }
  }

  override fun go(delta: Int) {
    check(!disposed)
    val next = index.toLong() + delta
    if (next < 0 || next >= history.size || delta == 0)return
    generation++
    index = next.toInt()
    publish(NavigationAction.Pop)
  }

  override fun back() = go(-1)

  override fun forward() = go(1)

  override suspend fun navigate(
    path: String,
    options: NavigateOptions,
  ): Boolean {
    check(!disposed)
    val ticket = ++generation
    val origin = current.value
    val parsed = parseLocation(path, options.state, basePathname = origin.pathname)
    val isHashOnly = path.startsWith("#")
    var target =
      parsed.copy(
        search =
          if (isHashOnly) {
            ""
          } else {
            parsed.search.ifEmpty { if (options.preserveQuery) origin.search else "" }
          },
        hash = parsed.hash.ifEmpty { if (options.preserveHash) origin.hash else "" },
      )
    var replace = options.replace
    val visited = mutableSetOf<String>()
    redirect@while (visited.add(target.url) && visited.size <= 32) {
      for (guard in guards.toList()) {
        val result = guard(target, origin)
        if (ticket != generation)return false
        when (result) {
          GuardDecision.Allow -> Unit
          GuardDecision.Block -> return false
          is GuardDecision.Redirect -> {
            target = parseLocation(result.path, basePathname = origin.pathname)
            replace = result.replace ?: replace
            continue@redirect
          }
        }
      }
      if (replace) {
        history[index] = target
        publish(NavigationAction.Replace)
      } else {
        history.subList(index + 1, history.size).clear()
        history.add(target)
        index++
        publish(NavigationAction.Push)
      }
      return true
    }
    return false
  }

  override suspend fun navigateTo(
    name: String,
    params: Map<String, String>,
    query: RouteQuery,
    options: NavigateOptions,
  ) = navigate(generatePath(name, params, query), options)

  suspend fun setQuery(
    query: RouteQuery,
    options: NavigateOptions = NavigateOptions(),
  ) = navigate(current.value.copy(search = stringifyQuery(query)).url, options)

  suspend fun setQueryParam(
    key: String,
    value: String?,
    options: NavigateOptions = NavigateOptions(),
  ): Boolean {
    val next = current.value.query.toMutableMap()
    if (value == null)next.remove(key)else next[key] = listOf(value)
    return setQuery(next, options)
  }

  suspend fun setHash(
    hash: String,
    options: NavigateOptions = NavigateOptions(),
  ) = navigate(current.value.copy(hash = if (hash.isEmpty())"" else "#" + hash.removePrefix("#")).url, options)

  override fun destroy() {
    disposed = true
    generation++
    listeners.clear()
    guards.clear()
  }
}

fun createMemoryRouter(
  entries: List<String> = listOf("/"),
  routes: List<RouteDefinition> = emptyList(),
  basePath: String = "",
  hashMode: Boolean = false,
): Navigation = Navigation(entries, routes, basePath, hashMode)

fun Registry.setRouter(router: Navigation) = bond(navigationKey, router)

fun Registry.getRouter(): Navigation = get(navigationKey) ?: createMemoryRouter().also { bond(navigationKey, it) }
