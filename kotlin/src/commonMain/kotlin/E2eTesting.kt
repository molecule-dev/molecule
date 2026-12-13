@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.time.Clock
import kotlin.time.Instant

// ============================================================================
// 1. @molecule/app-e2e — Core Contract, Errors, Environment & Runner Defaults
// ============================================================================

const val E2E_SANDBOX_MARKER_PATH = "/etc/mol/app-root"
const val E2E_DEV_SERVER_TIMEOUT_MS = 120_000L
const val E2E_SANDBOX_TEST_TIMEOUT_MS = 30_000L
const val E2E_DEFAULT_TEST_TIMEOUT_MS = 60_000L
const val E2E_SANDBOX_WORKERS = 2
const val E2E_SANDBOX_MAX_FAILURES = 8

class E2eUnsupportedException(
  val method: String,
  val alternative: String,
  val bondName: String = "this e2e bond",
) : UnsupportedOperationException("$method is not supported by $bondName. $alternative") {
  val errorName: String = "E2EUnsupportedError"
}

class E2eTimeoutException(
  message: String,
) : RuntimeException(message) {
  val errorName: String = "TimeoutError"
}

class E2eStrictModeException(
  val description: String,
  val count: Int,
) : IllegalStateException(
    "strict mode violation: $description resolved to $count elements. " +
      "Use .first(), .nth(i), .last() or a more specific locator.",
  ) {
  val errorName: String = "E2EStrictModeError"
}

data class E2eViewport(
  val width: Int,
  val height: Int,
)

data class E2eConnectOptions(
  val baseUrl: String? = null,
  val viewport: E2eViewport? = null,
  val timeoutMs: Long = 5_000L,
  val navigationTimeoutMs: Long = 30_000L,
)

data class E2eConsolePayload(
  val type: String,
  val text: String,
  val url: String? = null,
  val lineNumber: Int? = null,
  val columnNumber: Int? = null,
)

data class E2eErrorPayload(
  val message: String,
  val stack: String? = null,
)

enum class E2eNavigationKind(
  val wire: String,
) {
  Goto("goto"),
  Reload("reload"),
  Back("back"),
  Forward("forward"),
}

data class E2eScreenshotOptions(
  val fullPage: Boolean = false,
  val format: String = "png",
  val quality: Int? = null,
)

data class E2eScreenshot(
  val bytes: ByteArray,
  val format: String = "png",
  val width: Int = 0,
  val height: Int = 0,
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is E2eScreenshot) return false
    return bytes.contentEquals(other.bytes) &&
      format == other.format &&
      width == other.width &&
      height == other.height
  }

  override fun hashCode(): Int {
    var result = bytes.contentHashCode()
    result = 31 * result + format.hashCode()
    result = 31 * result + width
    result = 31 * result + height
    return result
  }
}

data class E2eTraceEntry(
  val timestampMs: Long,
  val action: String,
  val target: String? = null,
  val detail: String? = null,
  val durationMs: Long = 0L,
  val ok: Boolean = true,
)

data class E2eTraceRecording(
  val name: String,
  val entries: List<E2eTraceEntry>,
  val startedAtMs: Long,
  val stoppedAtMs: Long,
)

data class E2eInterceptedRequest(
  val url: String,
  val method: String = "GET",
  val headers: Map<String, String> = emptyMap(),
  val body: String? = null,
)

data class E2eMockResponse(
  val status: Int = 200,
  val headers: Map<String, String> = emptyMap(),
  val body: String = "",
  val contentType: String = "application/json",
)

data class E2eNetworkRoute(
  val urlPattern: String,
  val handler: suspend (E2eInterceptedRequest) -> E2eMockResponse?,
)

sealed interface E2eLocatorStep {
  data class Css(
    val selector: String,
  ) : E2eLocatorStep

  data class Text(
    val text: String,
    val exact: Boolean = false,
  ) : E2eLocatorStep

  data class Role(
    val role: String,
    val name: String? = null,
  ) : E2eLocatorStep

  data class Label(
    val label: String,
    val exact: Boolean = false,
  ) : E2eLocatorStep

  data class Placeholder(
    val placeholder: String,
    val exact: Boolean = false,
  ) : E2eLocatorStep

  data class TestId(
    val testId: String,
  ) : E2eLocatorStep

  data class Title(
    val title: String,
    val exact: Boolean = false,
  ) : E2eLocatorStep

  data class Alt(
    val alt: String,
    val exact: Boolean = false,
  ) : E2eLocatorStep

  data class Nth(
    val index: Int,
  ) : E2eLocatorStep

  data object Last : E2eLocatorStep

  data object Visible : E2eLocatorStep

  data class Filter(
    val hasText: String? = null,
    val hasNotText: String? = null,
  ) : E2eLocatorStep
}

data class E2eDomNode(
  val id: String,
  val tag: String,
  val text: String = "",
  val role: String? = null,
  val testId: String? = null,
  val label: String? = null,
  val placeholder: String? = null,
  val title: String? = null,
  val alt: String? = null,
  val value: String = "",
  val checked: Boolean = false,
  val enabled: Boolean = true,
  val visible: Boolean = true,
  val focused: Boolean = false,
  val classes: Set<String> = emptySet(),
  val attributes: Map<String, String> = emptyMap(),
  val css: Map<String, String> = emptyMap(),
)

interface E2eLocator {
  val steps: List<E2eLocatorStep>
  val description: String

  fun locator(selector: String): E2eLocator

  fun getByText(
    text: String,
    exact: Boolean = false,
  ): E2eLocator

  fun getByRole(
    role: String,
    name: String? = null,
  ): E2eLocator

  fun getByTestId(testId: String): E2eLocator

  fun getByLabel(
    label: String,
    exact: Boolean = false,
  ): E2eLocator

  fun getByPlaceholder(
    placeholder: String,
    exact: Boolean = false,
  ): E2eLocator

  fun first(): E2eLocator

  fun last(): E2eLocator

  fun nth(index: Int): E2eLocator

  fun filter(
    hasText: String? = null,
    hasNotText: String? = null,
  ): E2eLocator

  suspend fun count(): Int

  suspend fun isVisible(): Boolean

  suspend fun isHidden(): Boolean

  suspend fun isEnabled(): Boolean

  suspend fun isDisabled(): Boolean

  suspend fun isChecked(): Boolean

  suspend fun textContent(): String?

  suspend fun inputValue(): String

  suspend fun getAttribute(name: String): String?

  suspend fun click()

  suspend fun fill(value: String)

  suspend fun check()

  suspend fun uncheck()

  suspend fun focus()
}

interface E2ePage {
  val url: String
  val title: String
  val viewport: E2eViewport
  val isClosed: Boolean

  suspend fun goto(
    url: String,
    timeoutMs: Long? = null,
  )

  suspend fun reload(timeoutMs: Long? = null)

  suspend fun goBack()

  suspend fun goForward()

  suspend fun setViewportSize(viewport: E2eViewport): E2eViewport

  suspend fun evaluate(
    script: String,
    arg: JsonElement? = null,
  ): JsonElement

  fun locator(selector: String): E2eLocator

  fun getByText(
    text: String,
    exact: Boolean = false,
  ): E2eLocator

  fun getByRole(
    role: String,
    name: String? = null,
  ): E2eLocator

  fun getByTestId(testId: String): E2eLocator

  fun getByLabel(
    label: String,
    exact: Boolean = false,
  ): E2eLocator

  fun getByPlaceholder(
    placeholder: String,
    exact: Boolean = false,
  ): E2eLocator

  suspend fun screenshot(options: E2eScreenshotOptions = E2eScreenshotOptions()): E2eScreenshot

  suspend fun startTracing(name: String = "trace")

  suspend fun stopTracing(): E2eTraceRecording

  suspend fun route(
    urlPattern: String,
    handler: suspend (E2eInterceptedRequest) -> E2eMockResponse?,
  )

  suspend fun unroute(urlPattern: String)

  suspend fun unrouteAll()

  fun onConsole(listener: (E2eConsolePayload) -> Unit): () -> Unit

  fun onPageError(listener: (E2eErrorPayload) -> Unit): () -> Unit

  fun onClose(listener: () -> Unit): () -> Unit

  suspend fun close()
}

interface E2eTransport {
  suspend fun evaluate(
    source: String,
    arg: JsonElement? = null,
    timeoutMs: Long? = null,
  ): JsonElement

  suspend fun navigate(
    kind: E2eNavigationKind,
    url: String? = null,
    timeoutMs: Long? = null,
  )

  suspend fun viewport(
    width: Int,
    height: Int,
  ): E2eViewport

  fun url(): String

  fun onConsole(listener: (E2eConsolePayload) -> Unit): () -> Unit

  fun onPageError(listener: (E2eErrorPayload) -> Unit): () -> Unit

  fun onClose(listener: () -> Unit): () -> Unit

  suspend fun close()
}

interface E2eProvider {
  val name: String

  suspend fun connect(options: E2eConnectOptions = E2eConnectOptions()): E2ePage
}

val e2eKey = Key<E2eProvider>("e2e")

fun Registry.bondE2e(provider: E2eProvider) {
  bond(e2eKey, provider)
}

fun Registry.e2eOrNull(): E2eProvider? = get(e2eKey)

fun Registry.hasE2e(): Boolean = isBonded(e2eKey)

fun Registry.e2e(): E2eProvider =
  get(e2eKey)
    ?: error(
      "No e2e provider is bonded. Bond PlaywrightE2eProvider or PreviewE2eProvider via Registry.bondE2e(...) first.",
    )

data class E2eEnvironment(
  val env: Map<String, String> = emptyMap(),
  val isSandbox: Boolean = false,
  val installedBrowsers: Set<String> = emptySet(),
  val cpuCount: Int = 4,
  val hasAppDevScript: Boolean = false,
  val hasApiDevScript: Boolean = false,
  val appDir: String = ".",
  val apiDir: String = "../api",
)

data class E2eDevServer(
  val command: String,
  val cwd: String,
  val url: String,
  val reuseExistingServer: Boolean = true,
  val timeoutMs: Long = E2E_DEV_SERVER_TIMEOUT_MS,
)

data class E2eRunnerDefaults(
  val workers: String,
  val fullyParallel: Boolean,
  val retries: Int,
  val maxFailures: Int,
  val timeoutMs: Long,
  val webServer: List<E2eDevServer> = emptyList(),
)

fun playwrightBrowsersPath(
  env: Map<String, String> = emptyMap(),
  homeDir: String = "~",
): String {
  val fromEnv = env["PLAYWRIGHT_BROWSERS_PATH"]?.trim()
  if (!fromEnv.isNullOrEmpty() && fromEnv != "0") return fromEnv
  return "${homeDir.trimEnd('/')}/.cache/ms-playwright"
}

fun hasInstalledChromium(entries: Set<String>): Boolean = entries.any { it.startsWith("chromium") }

fun resolveE2eProviderName(environment: E2eEnvironment = E2eEnvironment()): String {
  val fromEnv = environment.env["MOL_E2E_PROVIDER"]?.trim()
  if (!fromEnv.isNullOrEmpty()) return fromEnv
  if (environment.isSandbox) {
    return if (hasInstalledChromium(environment.installedBrowsers)) "playwright" else "preview"
  }
  return "playwright"
}

fun e2eDevServers(environment: E2eEnvironment): List<E2eDevServer> {
  if (resolveE2eProviderName(environment) == "preview" || environment.isSandbox) return emptyList()
  if (!environment.env["APP_BASE"].isNullOrBlank()) return emptyList()
  if (!environment.hasAppDevScript) return emptyList()
  val servers = mutableListOf<E2eDevServer>()
  if (environment.hasApiDevScript && environment.env["VITE_API_URL"].isNullOrBlank()) {
    val apiPort = environment.env["PORT"]?.takeIf { it.isNotBlank() } ?: "4000"
    servers.add(
      E2eDevServer(
        command = "npm run dev",
        cwd = environment.apiDir,
        url = "http://localhost:$apiPort/health",
        reuseExistingServer = true,
        timeoutMs = E2E_DEV_SERVER_TIMEOUT_MS,
      ),
    )
  }
  val appPort = environment.env["VITE_PORT"]?.takeIf { it.isNotBlank() } ?: "3000"
  servers.add(
    E2eDevServer(
      command = "npm run dev",
      cwd = environment.appDir,
      url = "http://localhost:$appPort",
      reuseExistingServer = true,
      timeoutMs = E2E_DEV_SERVER_TIMEOUT_MS,
    ),
  )
  return servers
}

fun e2eRunnerDefaults(environment: E2eEnvironment = E2eEnvironment()): E2eRunnerDefaults {
  val preview = resolveE2eProviderName(environment) == "preview"
  val sandbox = environment.isSandbox
  val ci = !environment.env["CI"].isNullOrBlank()
  val webServer = e2eDevServers(environment)
  val sandboxWorkers = if (environment.cpuCount >= 2) E2E_SANDBOX_WORKERS else 1
  return E2eRunnerDefaults(
    workers =
      when {
        preview -> "1"
        sandbox -> sandboxWorkers.toString()
        else -> "50%"
      },
    fullyParallel = !preview,
    retries = if (ci && !sandbox) 2 else 0,
    maxFailures = if (sandbox) E2E_SANDBOX_MAX_FAILURES else 0,
    timeoutMs = if (sandbox) E2E_SANDBOX_TEST_TIMEOUT_MS else E2E_DEFAULT_TEST_TIMEOUT_MS,
    webServer = webServer,
  )
}

// ============================================================================
// In-Memory DOM & Page Engine (powers Playwright & Preview KMP abstractions)
// ============================================================================

private fun matchesCss(
  node: E2eDomNode,
  selector: String,
): Boolean {
  val s = selector.trim()
  return when {
    s.startsWith("#") -> node.id == s.substring(1)
    s.startsWith(".") -> s.substring(1) in node.classes
    s.startsWith("[") && s.endsWith("]") -> {
      val inner = s.substring(1, s.length - 1)
      val eq = inner.indexOf('=')
      if (eq < 0) {
        inner in node.attributes || (inner == "data-testid" && node.testId != null)
      } else {
        val attr = inner.substring(0, eq).trim()
        val expected = inner.substring(eq + 1).trim().trim('"', '\'')
        val actual = if (attr == "data-testid") node.testId ?: node.attributes[attr] else node.attributes[attr]
        actual == expected
      }
    }
    else -> node.tag.equals(s, ignoreCase = true)
  }
}

private fun matchesText(
  actual: String?,
  expected: String,
  exact: Boolean,
): Boolean {
  if (actual == null) return false
  return if (exact) actual == expected else actual.contains(expected, ignoreCase = true)
}

internal fun resolveLocatorNodes(
  nodes: List<E2eDomNode>,
  steps: List<E2eLocatorStep>,
): List<E2eDomNode> {
  var current = nodes
  for (step in steps) {
    current =
      when (step) {
        is E2eLocatorStep.Css -> current.filter { matchesCss(it, step.selector) }
        is E2eLocatorStep.Text -> current.filter { matchesText(it.text, step.text, step.exact) }
        is E2eLocatorStep.Role ->
          current.filter { node ->
            val roleMatch = node.role.equals(step.role, ignoreCase = true)
            val nameMatch =
              step.name == null ||
                matchesText(node.text, step.name, exact = false) ||
                matchesText(node.label, step.name, exact = false)
            roleMatch && nameMatch
          }
        is E2eLocatorStep.Label -> current.filter { matchesText(it.label, step.label, step.exact) }
        is E2eLocatorStep.Placeholder -> current.filter { matchesText(it.placeholder, step.placeholder, step.exact) }
        is E2eLocatorStep.TestId -> current.filter { it.testId == step.testId }
        is E2eLocatorStep.Title -> current.filter { matchesText(it.title, step.title, step.exact) }
        is E2eLocatorStep.Alt -> current.filter { matchesText(it.alt, step.alt, step.exact) }
        is E2eLocatorStep.Nth -> listOfNotNull(current.getOrNull(step.index))
        E2eLocatorStep.Last -> listOfNotNull(current.lastOrNull())
        E2eLocatorStep.Visible -> current.filter { it.visible }
        is E2eLocatorStep.Filter ->
          current.filter { node ->
            val okHas = step.hasText == null || node.text.contains(step.hasText, ignoreCase = true)
            val okHasNot = step.hasNotText == null || !node.text.contains(step.hasNotText, ignoreCase = true)
            okHas && okHasNot
          }
      }
  }
  return current
}

internal fun describeLocatorSteps(steps: List<E2eLocatorStep>): String =
  steps.joinToString(" >> ") { step ->
    when (step) {
      is E2eLocatorStep.Css -> "locator('${step.selector}')"
      is E2eLocatorStep.Text -> "getByText('${step.text}')"
      is E2eLocatorStep.Role ->
        if (step.name != null) "getByRole('${step.role}', name='${step.name}')" else "getByRole('${step.role}')"
      is E2eLocatorStep.Label -> "getByLabel('${step.label}')"
      is E2eLocatorStep.Placeholder -> "getByPlaceholder('${step.placeholder}')"
      is E2eLocatorStep.TestId -> "getByTestId('${step.testId}')"
      is E2eLocatorStep.Title -> "getByTitle('${step.title}')"
      is E2eLocatorStep.Alt -> "getByAltText('${step.alt}')"
      is E2eLocatorStep.Nth -> if (step.index == 0) "first()" else "nth(${step.index})"
      E2eLocatorStep.Last -> "last()"
      E2eLocatorStep.Visible -> "visible()"
      is E2eLocatorStep.Filter -> "filter(hasText=${step.hasText}, hasNotText=${step.hasNotText})"
    }
  }

open class InMemoryE2ePage(
  initialUrl: String = "about:blank",
  initialTitle: String = "",
  initialViewport: E2eViewport = E2eViewport(1280, 720),
  private val baseUrl: String? = null,
  private val nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
  private val onCloseCallback: (suspend () -> Unit)? = null,
) : E2ePage {
  private val history = mutableListOf(initialUrl)
  private var historyIndex: Int = 0
  private val domNodes = mutableListOf<E2eDomNode>()
  private val clickCounts = mutableMapOf<String, Int>()
  private val consoleListeners = mutableSetOf<(E2eConsolePayload) -> Unit>()
  private val pageErrorListeners = mutableSetOf<(E2eErrorPayload) -> Unit>()
  private val closeListeners = mutableSetOf<() -> Unit>()
  private val routes = mutableListOf<E2eNetworkRoute>()
  private var tracingActive: Boolean = false
  private var traceName: String = "trace"
  private var traceStartedAtMs: Long = 0L
  private val traceEntries = mutableListOf<E2eTraceEntry>()
  private var closed: Boolean = false

  override var url: String = initialUrl
    protected set
  override var title: String = initialTitle
  override var viewport: E2eViewport = initialViewport
    protected set
  override val isClosed: Boolean
    get() = closed

  fun setDom(nodes: List<E2eDomNode>) {
    domNodes.clear()
    domNodes.addAll(nodes)
  }

  fun addDomNode(node: E2eDomNode) {
    domNodes.removeAll { it.id == node.id }
    domNodes.add(node)
  }

  fun domSnapshot(): List<E2eDomNode> = domNodes.toList()

  fun clickCount(nodeId: String): Int = clickCounts[nodeId] ?: 0

  fun emitConsole(payload: E2eConsolePayload) {
    for (listener in consoleListeners.toList()) listener(payload)
  }

  fun emitPageError(payload: E2eErrorPayload) {
    for (listener in pageErrorListeners.toList()) listener(payload)
  }

  suspend fun dispatchNetworkRequest(request: E2eInterceptedRequest): E2eMockResponse? {
    recordTrace("network", request.url, request.method)
    for (route in routes.asReversed()) {
      if (matchesUrlPattern(request.url, route.urlPattern)) {
        val response = route.handler(request)
        if (response != null) return response
      }
    }
    return null
  }

  private fun matchesUrlPattern(
    url: String,
    pattern: String,
  ): Boolean {
    if (pattern == "*" || pattern == "**") return true
    if (!pattern.contains('*')) return url.contains(pattern)
    val regex =
      buildString {
        var i = 0
        while (i < pattern.length) {
          val ch = pattern[i]
          if (ch == '*') {
            if (i + 1 < pattern.length && pattern[i + 1] == '*') {
              append(".*")
              i += 2
            } else {
              append("[^/]*")
              i++
            }
          } else {
            if (ch in "\\^$.|+?()[]{}") append('\\')
            append(ch)
            i++
          }
        }
      }
    return Regex(regex).containsMatchIn(url)
  }

  protected fun recordTrace(
    action: String,
    target: String? = null,
    detail: String? = null,
    ok: Boolean = true,
  ) {
    if (!tracingActive) return
    traceEntries.add(
      E2eTraceEntry(
        timestampMs = nowMs(),
        action = action,
        target = target,
        detail = detail,
        ok = ok,
      ),
    )
  }

  private fun resolveUrl(raw: String): String {
    if (raw.startsWith("http://") || raw.startsWith("https://") || raw == "about:blank") return raw
    val base = baseUrl?.trimEnd('/') ?: return raw
    val path = if (raw.startsWith('/')) raw else "/$raw"
    return "$base$path"
  }

  override suspend fun goto(
    url: String,
    timeoutMs: Long?,
  ) {
    check(!closed) { "Page is closed" }
    val resolved = resolveUrl(url)
    while (history.size > historyIndex + 1) history.removeAt(history.lastIndex)
    history.add(resolved)
    historyIndex = history.lastIndex
    this.url = resolved
    recordTrace("goto", resolved)
  }

  override suspend fun reload(timeoutMs: Long?) {
    check(!closed) { "Page is closed" }
    recordTrace("reload", url)
  }

  override suspend fun goBack() {
    check(!closed) { "Page is closed" }
    if (historyIndex > 0) {
      historyIndex--
      url = history[historyIndex]
      recordTrace("goBack", url)
    }
  }

  override suspend fun goForward() {
    check(!closed) { "Page is closed" }
    if (historyIndex < history.lastIndex) {
      historyIndex++
      url = history[historyIndex]
      recordTrace("goForward", url)
    }
  }

  override suspend fun setViewportSize(viewport: E2eViewport): E2eViewport {
    check(!closed) { "Page is closed" }
    this.viewport = viewport
    recordTrace("setViewportSize", "${viewport.width}x${viewport.height}")
    return viewport
  }

  override suspend fun evaluate(
    script: String,
    arg: JsonElement?,
  ): JsonElement {
    check(!closed) { "Page is closed" }
    recordTrace("evaluate", script.take(64))
    return when (script.trim()) {
      "document.title" -> JsonPrimitive(title)
      "location.href" -> JsonPrimitive(url)
      else ->
        buildJsonObject {
          put("script", script)
          put("url", url)
          put("arg", arg ?: JsonNull)
        }
    }
  }

  private fun createLocator(steps: List<E2eLocatorStep>): E2eLocator = InMemoryE2eLocator(steps)

  override fun locator(selector: String): E2eLocator = createLocator(listOf(E2eLocatorStep.Css(selector)))

  override fun getByText(
    text: String,
    exact: Boolean,
  ): E2eLocator = createLocator(listOf(E2eLocatorStep.Text(text, exact)))

  override fun getByRole(
    role: String,
    name: String?,
  ): E2eLocator = createLocator(listOf(E2eLocatorStep.Role(role, name)))

  override fun getByTestId(testId: String): E2eLocator = createLocator(listOf(E2eLocatorStep.TestId(testId)))

  override fun getByLabel(
    label: String,
    exact: Boolean,
  ): E2eLocator = createLocator(listOf(E2eLocatorStep.Label(label, exact)))

  override fun getByPlaceholder(
    placeholder: String,
    exact: Boolean,
  ): E2eLocator = createLocator(listOf(E2eLocatorStep.Placeholder(placeholder, exact)))

  override suspend fun screenshot(options: E2eScreenshotOptions): E2eScreenshot {
    check(!closed) { "Page is closed" }
    recordTrace("screenshot", options.format, "fullPage=${options.fullPage}")
    val payload = "E2E_SCREENSHOT:${options.format}:${viewport.width}x${viewport.height}:$url".encodeToByteArray()
    return E2eScreenshot(bytes = payload, format = options.format, width = viewport.width, height = viewport.height)
  }

  override suspend fun startTracing(name: String) {
    tracingActive = true
    traceName = name
    traceStartedAtMs = nowMs()
    traceEntries.clear()
  }

  override suspend fun stopTracing(): E2eTraceRecording {
    val stopped = nowMs()
    tracingActive = false
    return E2eTraceRecording(
      name = traceName,
      entries = traceEntries.toList(),
      startedAtMs = traceStartedAtMs,
      stoppedAtMs = stopped,
    )
  }

  override suspend fun route(
    urlPattern: String,
    handler: suspend (E2eInterceptedRequest) -> E2eMockResponse?,
  ) {
    routes.add(E2eNetworkRoute(urlPattern, handler))
    recordTrace("route", urlPattern)
  }

  override suspend fun unroute(urlPattern: String) {
    routes.removeAll { it.urlPattern == urlPattern }
    recordTrace("unroute", urlPattern)
  }

  override suspend fun unrouteAll() {
    routes.clear()
    recordTrace("unrouteAll")
  }

  override fun onConsole(listener: (E2eConsolePayload) -> Unit): () -> Unit {
    consoleListeners.add(listener)
    return { consoleListeners.remove(listener) }
  }

  override fun onPageError(listener: (E2eErrorPayload) -> Unit): () -> Unit {
    pageErrorListeners.add(listener)
    return { pageErrorListeners.remove(listener) }
  }

  override fun onClose(listener: () -> Unit): () -> Unit {
    closeListeners.add(listener)
    return { closeListeners.remove(listener) }
  }

  override suspend fun close() {
    if (closed) return
    closed = true
    onCloseCallback?.invoke()
    for (listener in closeListeners.toList()) listener()
  }

  private fun mutateNode(
    nodeId: String,
    transform: (E2eDomNode) -> E2eDomNode,
  ) {
    val idx = domNodes.indexOfFirst { it.id == nodeId }
    if (idx >= 0) {
      domNodes[idx] = transform(domNodes[idx])
    }
  }

  private inner class InMemoryE2eLocator(
    override val steps: List<E2eLocatorStep>,
  ) : E2eLocator {
    override val description: String
      get() = describeLocatorSteps(steps)

    private fun resolveAll(): List<E2eDomNode> = resolveLocatorNodes(domNodes, steps)

    private fun resolveStrictSingle(): E2eDomNode {
      val matches = resolveAll()
      if (matches.isEmpty()) throw E2eTimeoutException("Timed out waiting for $description")
      if (matches.size > 1) throw E2eStrictModeException(description, matches.size)
      return matches.single()
    }

    override fun locator(selector: String): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Css(selector))

    override fun getByText(
      text: String,
      exact: Boolean,
    ): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Text(text, exact))

    override fun getByRole(
      role: String,
      name: String?,
    ): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Role(role, name))

    override fun getByTestId(testId: String): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.TestId(testId))

    override fun getByLabel(
      label: String,
      exact: Boolean,
    ): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Label(label, exact))

    override fun getByPlaceholder(
      placeholder: String,
      exact: Boolean,
    ): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Placeholder(placeholder, exact))

    override fun first(): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Nth(0))

    override fun last(): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Last)

    override fun nth(index: Int): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Nth(index))

    override fun filter(
      hasText: String?,
      hasNotText: String?,
    ): E2eLocator = InMemoryE2eLocator(steps + E2eLocatorStep.Filter(hasText, hasNotText))

    override suspend fun count(): Int = resolveAll().size

    override suspend fun isVisible(): Boolean = resolveAll().firstOrNull()?.visible == true

    override suspend fun isHidden(): Boolean = !isVisible()

    override suspend fun isEnabled(): Boolean = resolveStrictSingle().enabled

    override suspend fun isDisabled(): Boolean = !resolveStrictSingle().enabled

    override suspend fun isChecked(): Boolean = resolveStrictSingle().checked

    override suspend fun textContent(): String? = resolveStrictSingle().text

    override suspend fun inputValue(): String = resolveStrictSingle().value

    override suspend fun getAttribute(name: String): String? {
      val node = resolveStrictSingle()
      return if (name == "data-testid") node.testId ?: node.attributes[name] else node.attributes[name]
    }

    override suspend fun click() {
      val node = resolveStrictSingle()
      if (!node.enabled) throw E2eTimeoutException("$description is disabled")
      clickCounts[node.id] = (clickCounts[node.id] ?: 0) + 1
      recordTrace("click", description)
    }

    override suspend fun fill(value: String) {
      val node = resolveStrictSingle()
      if (!node.enabled) throw E2eTimeoutException("$description is disabled")
      mutateNode(node.id) { it.copy(value = value) }
      recordTrace("fill", description, value)
    }

    override suspend fun check() {
      val node = resolveStrictSingle()
      mutateNode(node.id) { it.copy(checked = true) }
      recordTrace("check", description)
    }

    override suspend fun uncheck() {
      val node = resolveStrictSingle()
      mutateNode(node.id) { it.copy(checked = false) }
      recordTrace("uncheck", description)
    }

    override suspend fun focus() {
      val node = resolveStrictSingle()
      for (i in domNodes.indices) {
        domNodes[i] = domNodes[i].copy(focused = domNodes[i].id == node.id)
      }
      recordTrace("focus", description)
    }
  }
}

// ============================================================================
// 2. @molecule/app-e2e-playwright — Playwright Browser Provider Bond
// ============================================================================

enum class PlaywrightBrowserName(
  val wire: String,
) {
  Chromium("chromium"),
  Firefox("firefox"),
  Webkit("webkit"),
  ;

  companion object {
    fun fromWire(value: String): PlaywrightBrowserName =
      entries.firstOrNull { it.wire == value }
        ?: throw IllegalArgumentException("unknown browser \"$value\" — use chromium, firefox or webkit")
  }
}

data class PlaywrightConnectOptions(
  val browser: PlaywrightBrowserName? = null,
  val headed: Boolean? = null,
  val baseUrl: String? = null,
  val viewport: E2eViewport? = null,
  val timeoutMs: Long = 5_000L,
  val navigationTimeoutMs: Long = 30_000L,
)

data class PlaywrightLaunchRecord(
  val browser: PlaywrightBrowserName,
  val headless: Boolean,
  val options: E2eConnectOptions,
  var contextClosed: Boolean = false,
  var browserClosed: Boolean = false,
)

interface PlaywrightDriver {
  suspend fun launch(
    browser: PlaywrightBrowserName,
    headless: Boolean,
    options: E2eConnectOptions,
  ): E2ePage
}

class SimulatedPlaywrightDriver : PlaywrightDriver {
  val launches = mutableListOf<PlaywrightLaunchRecord>()

  override suspend fun launch(
    browser: PlaywrightBrowserName,
    headless: Boolean,
    options: E2eConnectOptions,
  ): E2ePage {
    val record = PlaywrightLaunchRecord(browser = browser, headless = headless, options = options)
    launches.add(record)
    return InMemoryE2ePage(
      initialUrl = options.baseUrl ?: "about:blank",
      initialViewport = options.viewport ?: E2eViewport(1280, 720),
      baseUrl = options.baseUrl,
      onCloseCallback = {
        runCatching { record.contextClosed = true }
        runCatching { record.browserClosed = true }
      },
    )
  }
}

class PlaywrightE2eProvider(
  private val defaultBrowser: PlaywrightBrowserName = PlaywrightBrowserName.Chromium,
  private val env: Map<String, String> = emptyMap(),
  private val driver: PlaywrightDriver = SimulatedPlaywrightDriver(),
) : E2eProvider {
  override val name: String = "playwright"

  fun resolveBrowser(explicit: PlaywrightBrowserName? = null): PlaywrightBrowserName {
    if (explicit != null) return explicit
    val fromEnv = env["MOL_E2E_BROWSER"]?.trim()
    if (!fromEnv.isNullOrEmpty()) return PlaywrightBrowserName.fromWire(fromEnv)
    return defaultBrowser
  }

  fun isHeadless(headed: Boolean? = null): Boolean = !(headed ?: (env["MOL_E2E_HEADED"] == "1"))

  override suspend fun connect(options: E2eConnectOptions): E2ePage =
    connectPlaywright(
      PlaywrightConnectOptions(
        baseUrl = options.baseUrl,
        viewport = options.viewport,
        timeoutMs = options.timeoutMs,
        navigationTimeoutMs = options.navigationTimeoutMs,
      ),
    )

  suspend fun connectPlaywright(options: PlaywrightConnectOptions = PlaywrightConnectOptions()): E2ePage {
    val browser = resolveBrowser(options.browser)
    val headless = isHeadless(options.headed)
    val connectOptions =
      E2eConnectOptions(
        baseUrl = options.baseUrl,
        viewport = options.viewport,
        timeoutMs = options.timeoutMs,
        navigationTimeoutMs = options.navigationTimeoutMs,
      )
    return try {
      driver.launch(browser, headless, connectOptions)
    } catch (error: Throwable) {
      val msg = error.message.orEmpty()
      if (msg.contains("Executable doesn't exist") || msg.contains("browserType.launch")) {
        throw IllegalStateException(
          "$msg\n\nInstall the browsers once with: npx playwright install ${browser.wire}\n" +
            "(MOL_E2E_PROVIDER=preview drives the live IDE preview instead).",
          error,
        )
      }
      throw error
    }
  }
}

// ============================================================================
// 3. @molecule/app-e2e-preview — Live Preview Hub, Bridges, Console Log & Bond
// ============================================================================

const val E2E_WS_PATH = "/__mol/e2e"
const val E2E_CLIENT_PATH = "/__mol/e2e-client.js"
const val E2E_RUNTIME_PATH = "/__mol/e2e-runtime.js"
const val E2E_PREVIEW_BROWSER_LOG_ENV = "MOL_PREVIEW_BROWSER_LOG"
const val E2E_DEFAULT_CONNECT_TIMEOUT_MS = 5_000L
const val E2E_NO_PAGE_MEMORY_MS = 60_000L
private const val PREVIEW_MAX_LOG_ENTRY_CHARS = 2000

data class PreviewPagePeer(
  val id: String,
  val href: String,
  val title: String = "",
  val hidden: Boolean = false,
  val framed: Boolean = true,
  val base: String = "/",
  val connectedAtMs: Long = 0L,
  val lastSeenMs: Long = 0L,
)

class PreviewE2eHub(
  val token: String = "mol-preview-token",
  private val nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
  private val peers = linkedMapOf<String, PreviewPagePeer>()
  private val disconnectCallbacks = mutableMapOf<String, MutableList<() -> Unit>>()
  var closed: Boolean = false
    private set

  fun isDriverAuthorized(
    remoteAddress: String,
    providedToken: String?,
  ): Boolean {
    val loopback = remoteAddress == "127.0.0.1" || remoteAddress == "::1" || remoteAddress == "::ffff:127.0.0.1"
    return loopback && providedToken == token
  }

  fun isPageAuthorized(
    originHost: String?,
    hostHeader: String?,
    providedToken: String?,
  ): Boolean =
    providedToken == token ||
      (!originHost.isNullOrBlank() && originHost.equals(hostHeader, ignoreCase = true))

  fun registerPeer(peer: PreviewPagePeer) {
    val now = nowMs()
    val stamped =
      peer.copy(
        connectedAtMs = if (peer.connectedAtMs == 0L) now else peer.connectedAtMs,
        lastSeenMs = if (peer.lastSeenMs == 0L) now else peer.lastSeenMs,
      )
    peers[peer.id] = stamped
  }

  fun disconnectPeer(peerId: String) {
    peers.remove(peerId)
    val callbacks = disconnectCallbacks.remove(peerId).orEmpty()
    for (cb in callbacks) cb()
  }

  fun onPeerDisconnect(
    peerId: String,
    callback: () -> Unit,
  ) {
    disconnectCallbacks.getOrPut(peerId) { mutableListOf() }.add(callback)
  }

  fun pages(): List<PreviewPagePeer> = peers.values.toList()

  fun selectPreferredPeer(preferredPageId: String? = null): PreviewPagePeer? {
    if (preferredPageId != null) {
      return peers[preferredPageId]
    }
    val all = peers.values.toList()
    if (all.isEmpty()) return null
    val visible = all.filterNot { it.hidden }
    val pool = visible.ifEmpty { all }
    return pool.maxByOrNull { it.lastSeenMs }
  }

  fun close() {
    closed = true
    val ids = peers.keys.toList()
    for (id in ids) disconnectPeer(id)
  }
}

private const val BRIDGE_SENTINEL = "mol:[a-z0-9]+(?:-[a-z0-9]+)*-(?:bridge|shim)"
private val BRIDGE_DELIMITED_REGION =
  Regex("""[ \t]*<!--\s*($BRIDGE_SENTINEL):start\s*-->[\s\S]*?<!--\s*\1:end\s*-->[ \t]*\n?""")
private val BRIDGE_SENTINEL_INLINE_SCRIPT =
  Regex("""[ \t]*<!--\s*$BRIDGE_SENTINEL\s*-->\s*<script\b(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?</script>[ \t]*\n?""")
private val BRIDGE_SCRIPT_TAG =
  Regex(
    """[ \t]*<script\b[^>]*\bsrc\s*=\s*["'](?:[^"']*/)?__mol/[^"']*["'][^>]*>[\s\S]*?</script>[ \t]*\n?""",
    RegexOption.IGNORE_CASE,
  )
private val BRIDGE_SENTINEL_COMMENT = Regex("""[ \t]*<!--\s*$BRIDGE_SENTINEL\s*-->[ \t]*\n?""")

fun stripPreviewBridges(html: String): String =
  html
    .replace(BRIDGE_DELIMITED_REGION, "")
    .replace(BRIDGE_SENTINEL_INLINE_SCRIPT, "")
    .replace(BRIDGE_SCRIPT_TAG, "")
    .replace(BRIDGE_SENTINEL_COMMENT, "")

fun findPreviewBridgeReferences(htmlFiles: Map<String, String>): List<String> =
  htmlFiles.entries
    .filter { (path, content) ->
      (path.endsWith(".html", ignoreCase = true) || path.endsWith(".htm", ignoreCase = true)) &&
        content.contains("/__mol/")
    }.map { it.key }
    .sorted()

fun formatPreviewLogEntry(
  eventType: String,
  level: String? = null,
  message: String = "",
  url: String? = null,
  lineNumber: Int? = null,
  stack: String? = null,
  nowMs: Long = Clock.System.now().toEpochMilliseconds(),
): String? {
  val stamp = Instant.fromEpochMilliseconds(nowMs).toString()
  return when (eventType) {
    "console" -> {
      val resolvedLevel =
        when (level) {
          "warning" -> "warn"
          null, "" -> "log"
          else -> level
        }
      "[$stamp] [$resolvedLevel] ${message.take(PREVIEW_MAX_LOG_ENTRY_CHARS)}\n"
    }
    "pageerror" -> {
      val where = if (!url.isNullOrEmpty()) " ($url:${lineNumber ?: 0})" else ""
      val stackSuffix = if (!stack.isNullOrEmpty()) "\n$stack" else ""
      val body = "Uncaught: ${message.ifEmpty { "Error" }}$where$stackSuffix"
      "[$stamp] [error] ${body.take(PREVIEW_MAX_LOG_ENTRY_CHARS)}\n"
    }
    else -> null
  }
}

fun discoverPreviewPorts(
  explicitPort: Int? = null,
  env: Map<String, String> = emptyMap(),
): List<Int> =
  listOfNotNull(
    explicitPort,
    env["MOL_E2E_PREVIEW_PORT"]?.toIntOrNull(),
    5173,
    env["VITE_PORT"]?.toIntOrNull(),
    3000,
  ).filter { it > 0 }.distinct()

class InMemoryE2eTransport(
  initialUrl: String = "http://localhost:5173/",
  initialViewport: E2eViewport = E2eViewport(1280, 720),
) : E2eTransport {
  private val backing = InMemoryE2ePage(initialUrl = initialUrl, initialViewport = initialViewport)

  fun backingPage(): InMemoryE2ePage = backing

  override suspend fun evaluate(
    source: String,
    arg: JsonElement?,
    timeoutMs: Long?,
  ): JsonElement = backing.evaluate(source, arg)

  override suspend fun navigate(
    kind: E2eNavigationKind,
    url: String?,
    timeoutMs: Long?,
  ) {
    when (kind) {
      E2eNavigationKind.Goto -> backing.goto(url ?: backing.url, timeoutMs)
      E2eNavigationKind.Reload -> backing.reload(timeoutMs)
      E2eNavigationKind.Back -> backing.goBack()
      E2eNavigationKind.Forward -> backing.goForward()
    }
  }

  override suspend fun viewport(
    width: Int,
    height: Int,
  ): E2eViewport = backing.setViewportSize(E2eViewport(width, height))

  override fun url(): String = backing.url

  override fun onConsole(listener: (E2eConsolePayload) -> Unit): () -> Unit = backing.onConsole(listener)

  override fun onPageError(listener: (E2eErrorPayload) -> Unit): () -> Unit = backing.onPageError(listener)

  override fun onClose(listener: () -> Unit): () -> Unit = backing.onClose(listener)

  override suspend fun close() = backing.close()
}

class EvaluateE2ePage(
  private val transport: E2eTransport,
  private val bondName: String = "the preview bond",
  private val backingDom: InMemoryE2ePage? = (transport as? InMemoryE2eTransport)?.backingPage(),
) : E2ePage {
  private var closed: Boolean = false
  private var currentViewport: E2eViewport = backingDom?.viewport ?: E2eViewport(1280, 720)
  override val url: String
    get() = transport.url()
  override val title: String
    get() = backingDom?.title ?: ""
  override val viewport: E2eViewport
    get() = currentViewport
  override val isClosed: Boolean
    get() = closed

  override suspend fun goto(
    url: String,
    timeoutMs: Long?,
  ) {
    transport.navigate(E2eNavigationKind.Goto, url, timeoutMs)
  }

  override suspend fun reload(timeoutMs: Long?) {
    transport.navigate(E2eNavigationKind.Reload, null, timeoutMs)
  }

  override suspend fun goBack() {
    transport.navigate(E2eNavigationKind.Back)
  }

  override suspend fun goForward() {
    transport.navigate(E2eNavigationKind.Forward)
  }

  override suspend fun setViewportSize(viewport: E2eViewport): E2eViewport {
    currentViewport = transport.viewport(viewport.width, viewport.height)
    return currentViewport
  }

  override suspend fun evaluate(
    script: String,
    arg: JsonElement?,
  ): JsonElement = transport.evaluate(script, arg)

  private fun requireBacking(): InMemoryE2ePage =
    backingDom ?: throw E2eUnsupportedException("locator", "Attach an InMemoryE2eTransport or browser runtime.", bondName)

  override fun locator(selector: String): E2eLocator = requireBacking().locator(selector)

  override fun getByText(
    text: String,
    exact: Boolean,
  ): E2eLocator = requireBacking().getByText(text, exact)

  override fun getByRole(
    role: String,
    name: String?,
  ): E2eLocator = requireBacking().getByRole(role, name)

  override fun getByTestId(testId: String): E2eLocator = requireBacking().getByTestId(testId)

  override fun getByLabel(
    label: String,
    exact: Boolean,
  ): E2eLocator = requireBacking().getByLabel(label, exact)

  override fun getByPlaceholder(
    placeholder: String,
    exact: Boolean,
  ): E2eLocator = requireBacking().getByPlaceholder(placeholder, exact)

  override suspend fun screenshot(options: E2eScreenshotOptions): E2eScreenshot =
    throw E2eUnsupportedException(
      "page.screenshot()",
      "Switch to PlaywrightE2eProvider for pixel screenshots.",
      bondName,
    )

  override suspend fun startTracing(name: String) = requireBacking().startTracing(name)

  override suspend fun stopTracing(): E2eTraceRecording = requireBacking().stopTracing()

  override suspend fun route(
    urlPattern: String,
    handler: suspend (E2eInterceptedRequest) -> E2eMockResponse?,
  ): Unit =
    throw E2eUnsupportedException(
      "page.route()",
      "Use E2eMockServer or PlaywrightE2eProvider for network interception.",
      bondName,
    )

  override suspend fun unroute(urlPattern: String): Unit =
    throw E2eUnsupportedException(
      "page.unroute()",
      "Use E2eMockServer or PlaywrightE2eProvider for network interception.",
      bondName,
    )

  override suspend fun unrouteAll(): Unit =
    throw E2eUnsupportedException(
      "page.unrouteAll()",
      "Use E2eMockServer or PlaywrightE2eProvider for network interception.",
      bondName,
    )

  override fun onConsole(listener: (E2eConsolePayload) -> Unit): () -> Unit = transport.onConsole(listener)

  override fun onPageError(listener: (E2eErrorPayload) -> Unit): () -> Unit = transport.onPageError(listener)

  override fun onClose(listener: () -> Unit): () -> Unit = transport.onClose(listener)

  override suspend fun close() {
    if (closed) return
    closed = true
    transport.close()
  }
}

class PreviewE2eProvider(
  val hub: PreviewE2eHub = PreviewE2eHub(),
  private val preferredPageId: String? = null,
  private val transportFactory: suspend (PreviewPagePeer, E2eConnectOptions) -> E2eTransport = { peer, opts ->
    InMemoryE2eTransport(peer.href, opts.viewport ?: E2eViewport(1280, 720))
  },
) : E2eProvider {
  override val name: String = "preview"

  fun listPages(): List<PreviewPagePeer> = hub.pages()

  override suspend fun connect(options: E2eConnectOptions): E2ePage {
    val peer =
      hub.selectPreferredPeer(preferredPageId)
        ?: throw E2eTimeoutException("No live preview page connected to hub within ${options.timeoutMs}ms.")
    val transport = transportFactory(peer, options)
    return EvaluateE2ePage(transport = transport, bondName = "the preview bond")
  }
}

// ============================================================================
// 4. @molecule/app-e2e-fixtures-default — Console Guard, Expect & Fixtures
// ============================================================================

val E2E_CONSOLE_ALWAYS_IGNORE: List<Regex> =
  listOf(
    Regex("\\[vite\\].*connecting", RegexOption.IGNORE_CASE),
    Regex("\\[vite\\].*server connection lost", RegexOption.IGNORE_CASE),
    Regex("service worker.*404", RegexOption.IGNORE_CASE),
    Regex("devtools failed to load source ?map.*https://", RegexOption.IGNORE_CASE),
  )

data class E2eConsoleErrorEntry(
  val type: String,
  val text: String,
  val location: String? = null,
)

class E2eConsoleGuard(
  private val allowPatterns: MutableList<String?> = mutableListOf(),
) {
  private val captured = mutableListOf<E2eConsoleErrorEntry>()

  fun allowConsoleError(pattern: String? = null) {
    allowPatterns.add(pattern)
  }

  fun shouldIgnore(text: String): Boolean {
    if (E2E_CONSOLE_ALWAYS_IGNORE.any { it.containsMatchIn(text) }) return true
    return allowPatterns.any { pattern ->
      if (pattern == null) {
        true
      } else {
        runCatching { Regex(pattern).containsMatchIn(text) }.getOrElse { text.contains(pattern) }
      }
    }
  }

  fun attach(page: E2ePage): () -> Unit {
    val offError =
      page.onPageError { err ->
        if (!shouldIgnore(err.message)) {
          captured.add(E2eConsoleErrorEntry(type = "pageerror", text = err.message))
        }
      }
    val offConsole =
      page.onConsole { msg ->
        if (msg.type == "error" && !shouldIgnore(msg.text)) {
          val location = msg.url?.let { "$it:${msg.lineNumber ?: 0}" }
          captured.add(E2eConsoleErrorEntry(type = "console.error", text = msg.text, location = location))
        }
      }
    return {
      offError()
      offConsole()
    }
  }

  fun errors(): List<E2eConsoleErrorEntry> = captured.toList()

  fun assertNoErrors() {
    if (captured.isEmpty()) return
    val lines =
      captured.joinToString("\n") { e ->
        val loc = e.location?.let { "  ($it)" }.orEmpty()
        "  - [${e.type}] ${e.text}$loc"
      }
    throw AssertionError("Browser console error(s) during test (${captured.size}):\n$lines")
  }
}

class E2eLocatorAssertions(
  private val locator: E2eLocator,
  private val timeoutMs: Long = 5_000L,
  private val negated: Boolean = false,
  private val pollIntervalMs: Long = 20L,
) {
  val not: E2eLocatorAssertions
    get() = E2eLocatorAssertions(locator, timeoutMs, !negated, pollIntervalMs)

  private suspend fun poll(
    label: String,
    predicate: suspend () -> Boolean,
  ) {
    var elapsedMs = 0L
    while (true) {
      val result =
        try {
          predicate()
        } catch (strict: E2eStrictModeException) {
          throw strict
        } catch (_: E2eTimeoutException) {
          false
        }
      val passed = if (negated) !result else result
      if (passed) return
      if (elapsedMs >= timeoutMs) {
        val prefix = if (negated) "not " else ""
        throw E2eTimeoutException("Expect ${locator.description} $prefix$label timed out after ${timeoutMs}ms")
      }
      val step = pollIntervalMs.coerceAtLeast(1L)
      delay(step)
      elapsedMs += step
    }
  }

  suspend fun toBeVisible() = poll("toBeVisible") { locator.isVisible() }

  suspend fun toBeHidden() = poll("toBeHidden") { locator.isHidden() }

  suspend fun toHaveCount(expected: Int) = poll("toHaveCount($expected)") { locator.count() == expected }

  suspend fun toHaveText(expected: String) = poll("toHaveText('$expected')") { locator.textContent() == expected }

  suspend fun toContainText(expected: String) = poll("toContainText('$expected')") { locator.textContent()?.contains(expected) == true }

  suspend fun toHaveValue(expected: String) = poll("toHaveValue('$expected')") { locator.inputValue() == expected }

  suspend fun toHaveAttribute(
    name: String,
    expected: String?,
  ) = poll("toHaveAttribute('$name', '$expected')") { locator.getAttribute(name) == expected }

  suspend fun toBeEnabled() = poll("toBeEnabled") { locator.isEnabled() }

  suspend fun toBeDisabled() = poll("toBeDisabled") { locator.isDisabled() }

  suspend fun toBeChecked() = poll("toBeChecked") { locator.isChecked() }
}

class E2ePageAssertions(
  private val page: E2ePage,
  private val timeoutMs: Long = 5_000L,
  private val negated: Boolean = false,
  private val pollIntervalMs: Long = 20L,
) {
  val not: E2ePageAssertions
    get() = E2ePageAssertions(page, timeoutMs, !negated, pollIntervalMs)

  private suspend fun poll(
    label: String,
    predicate: () -> Boolean,
  ) {
    var elapsedMs = 0L
    while (true) {
      val passed = if (negated) !predicate() else predicate()
      if (passed) return
      if (elapsedMs >= timeoutMs) {
        val prefix = if (negated) "not " else ""
        throw E2eTimeoutException("Expect page $prefix$label timed out after ${timeoutMs}ms")
      }
      val step = pollIntervalMs.coerceAtLeast(1L)
      delay(step)
      elapsedMs += step
    }
  }

  suspend fun toHaveUrl(expected: String) = poll("toHaveUrl('$expected')") { page.url == expected }

  suspend fun toHaveUrl(pattern: Regex) = poll("toHaveUrl($pattern)") { pattern.containsMatchIn(page.url) }

  suspend fun toHaveTitle(expected: String) = poll("toHaveTitle('$expected')") { page.title == expected }
}

fun expectLocator(
  locator: E2eLocator,
  timeoutMs: Long = 5_000L,
): E2eLocatorAssertions = E2eLocatorAssertions(locator, timeoutMs)

fun expectPage(
  page: E2ePage,
  timeoutMs: Long = 5_000L,
): E2ePageAssertions = E2ePageAssertions(page, timeoutMs)

// Default E2E Fixtures: Users, Sessions, Seed/Reset, Clock, Mock Server

data class E2eFixtureUser(
  val id: String,
  val email: String,
  val name: String,
  val role: String = "user",
  val token: String = "tok-$id",
)

data class E2eFixtureSession(
  val id: String,
  val userId: String,
  val token: String,
  val createdAtMs: Long,
  val expiresAtMs: Long,
)

class E2eTestClock(
  private val initialEpochMs: Long = 1_700_000_000_000L,
) {
  private var currentEpochMs: Long = initialEpochMs

  fun nowMs(): Long = currentEpochMs

  fun nowInstant(): Instant = Instant.fromEpochMilliseconds(currentEpochMs)

  fun setFixed(epochMs: Long) {
    currentEpochMs = epochMs
  }

  fun advanceBy(deltaMs: Long) {
    require(deltaMs >= 0L) { "Cannot advance clock by negative delta: $deltaMs" }
    currentEpochMs += deltaMs
  }

  fun reset() {
    currentEpochMs = initialEpochMs
  }
}

class E2eMockServer {
  private data class RegisteredRoute(
    val method: String?,
    val pathPrefix: String,
    val handler: (E2eInterceptedRequest) -> E2eMockResponse,
  )

  private val routes = mutableListOf<RegisteredRoute>()
  private val recorded = mutableListOf<E2eInterceptedRequest>()

  fun route(
    method: String? = null,
    pathPrefix: String,
    handler: (E2eInterceptedRequest) -> E2eMockResponse,
  ) {
    routes.add(RegisteredRoute(method?.uppercase(), pathPrefix, handler))
  }

  fun get(
    pathPrefix: String,
    handler: (E2eInterceptedRequest) -> E2eMockResponse,
  ) = route("GET", pathPrefix, handler)

  fun post(
    pathPrefix: String,
    handler: (E2eInterceptedRequest) -> E2eMockResponse,
  ) = route("POST", pathPrefix, handler)

  fun handle(request: E2eInterceptedRequest): E2eMockResponse {
    recorded.add(request)
    val method = request.method.uppercase()
    val match =
      routes.asReversed().firstOrNull { route ->
        (route.method == null || route.method == method) && request.url.contains(route.pathPrefix)
      }
    return match?.handler?.invoke(request) ?: E2eMockResponse(status = 404, body = """{"error":"Not Found"}""")
  }

  fun recordedRequests(): List<E2eInterceptedRequest> = recorded.toList()

  fun reset() {
    routes.clear()
    recorded.clear()
  }
}

class E2eDefaultFixtures(
  val clock: E2eTestClock = E2eTestClock(),
  val mockServer: E2eMockServer = E2eMockServer(),
) {
  private var userSeq = 0
  private var sessionSeq = 0
  private val userStore = linkedMapOf<String, E2eFixtureUser>()
  private val sessionStore = linkedMapOf<String, E2eFixtureSession>()
  private val seedStore = linkedMapOf<String, JsonElement>()

  fun createUser(
    email: String = "user-${userSeq + 1}@example.test",
    name: String = "Test User ${userSeq + 1}",
    role: String = "user",
  ): E2eFixtureUser {
    userSeq++
    val id = "user-$userSeq"
    val user = E2eFixtureUser(id = id, email = email, name = name, role = role)
    userStore[id] = user
    return user
  }

  fun createAdmin(
    email: String = "admin@example.test",
    name: String = "Admin User",
  ): E2eFixtureUser = createUser(email = email, name = name, role = "admin")

  fun users(): List<E2eFixtureUser> = userStore.values.toList()

  fun createSession(
    userId: String,
    ttlMs: Long = 3_600_000L,
  ): E2eFixtureSession {
    require(userId in userStore) { "Unknown fixture user: $userId" }
    sessionSeq++
    val now = clock.nowMs()
    val id = "sess-$sessionSeq"
    val session =
      E2eFixtureSession(
        id = id,
        userId = userId,
        token = "session-token-$sessionSeq",
        createdAtMs = now,
        expiresAtMs = now + ttlMs,
      )
    sessionStore[id] = session
    return session
  }

  fun sessionByToken(token: String): E2eFixtureSession? {
    val now = clock.nowMs()
    return sessionStore.values.firstOrNull { it.token == token && it.expiresAtMs > now }
  }

  fun revokeSession(sessionId: String): Boolean = sessionStore.remove(sessionId) != null

  fun seed(
    key: String,
    value: JsonElement,
  ) {
    seedStore[key] = value
  }

  fun seedAll(entries: Map<String, JsonElement>) {
    seedStore.putAll(entries)
  }

  fun getSeeded(key: String): JsonElement? = seedStore[key]

  fun seededKeys(): Set<String> = seedStore.keys.toSet()

  fun reset() {
    userSeq = 0
    sessionSeq = 0
    userStore.clear()
    sessionStore.clear()
    seedStore.clear()
    clock.reset()
    mockServer.reset()
  }
}
