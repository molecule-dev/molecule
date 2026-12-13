@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlin.time.Clock

const val PREVIEW_CACHE_BUSTER_PARAM = "_r"
const val MIN_PREVIEW_ZOOM = 0.25
const val MAX_PREVIEW_ZOOM = 4.0

enum class DeviceFrame(
  val wire: String,
) {
  None("none"),
  Mobile("mobile"),
  Tablet("tablet"),
  Desktop("desktop"),
  ;

  companion object {
    fun fromWire(value: String?): DeviceFrame? = entries.firstOrNull { it.wire == value }
  }
}

enum class PreviewOrientation(
  val wire: String,
) {
  Portrait("portrait"),
  Landscape("landscape"),
  ;

  fun toggled(): PreviewOrientation = if (this == Portrait) Landscape else Portrait

  companion object {
    fun fromWire(value: String?): PreviewOrientation? = entries.firstOrNull { it.wire == value }
  }
}

data class PreviewDevicePreset(
  val frame: DeviceFrame,
  val label: String,
  val widthPx: Int?,
  val heightPx: Int?,
  val rotatable: Boolean,
  val userAgent: String? = null,
)

val PREVIEW_DEVICE_PRESETS: Map<DeviceFrame, PreviewDevicePreset> =
  mapOf(
    DeviceFrame.None to
      PreviewDevicePreset(
        frame = DeviceFrame.None,
        label = "Responsive",
        widthPx = null,
        heightPx = null,
        rotatable = false,
      ),
    DeviceFrame.Desktop to
      PreviewDevicePreset(
        frame = DeviceFrame.Desktop,
        label = "Desktop",
        widthPx = null,
        heightPx = null,
        rotatable = false,
      ),
    DeviceFrame.Tablet to
      PreviewDevicePreset(
        frame = DeviceFrame.Tablet,
        label = "Tablet",
        widthPx = 768,
        heightPx = 1024,
        rotatable = true,
        userAgent = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
      ),
    DeviceFrame.Mobile to
      PreviewDevicePreset(
        frame = DeviceFrame.Mobile,
        label = "Mobile",
        widthPx = 375,
        heightPx = 667,
        rotatable = true,
        userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
      ),
  )

fun previewPresetFor(device: DeviceFrame): PreviewDevicePreset = PREVIEW_DEVICE_PRESETS.getValue(device)

fun previewViewportFor(
  device: DeviceFrame,
  orientation: PreviewOrientation = PreviewOrientation.Portrait,
): Pair<Int?, Int?> {
  val preset = previewPresetFor(device)
  val w = preset.widthPx
  val h = preset.heightPx
  if (!preset.rotatable || w == null || h == null) return w to h
  return if (orientation == PreviewOrientation.Landscape) h to w else w to h
}

enum class PreviewConsoleLevel(
  val wire: String,
) {
  Log("log"),
  Info("info"),
  Warn("warn"),
  Error("error"),
  Debug("debug"),
  ;

  companion object {
    fun fromWire(value: String?): PreviewConsoleLevel =
      when (value?.lowercase()) {
        "warning", "warn" -> Warn
        "error" -> Error
        "info" -> Info
        "debug" -> Debug
        else -> Log
      }
  }
}

data class PreviewConsoleMessage(
  val level: PreviewConsoleLevel,
  val message: String,
  val timestampMs: Long,
  val sourceUrl: String? = null,
  val lineNumber: Int? = null,
  val columnNumber: Int? = null,
)

data class PreviewRuntimeError(
  val message: String,
  val stack: String? = null,
  val timestampMs: Long,
  val sourceUrl: String? = null,
  val lineNumber: Int? = null,
)

data class PreviewConfig(
  val url: String,
  val defaultDevice: DeviceFrame = DeviceFrame.None,
  val interactive: Boolean = true,
  val defaultZoom: Double = 1.0,
  val defaultOrientation: PreviewOrientation = PreviewOrientation.Portrait,
)

data class IframePreviewConfig(
  val defaultUrl: String = "",
  val defaultDevice: DeviceFrame = DeviceFrame.None,
  val defaultZoom: Double = 1.0,
  val defaultOrientation: PreviewOrientation = PreviewOrientation.Portrait,
  val maxConsoleEntries: Int = 200,
  val externalOpener: ((String) -> Unit)? = null,
  val nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
)

data class PreviewState(
  val url: String,
  val currentUrl: String,
  val isLoading: Boolean,
  val device: DeviceFrame,
  val error: String?,
  val isConnected: Boolean,
  val canGoBack: Boolean,
  val canGoForward: Boolean,
  val loadNonce: Int,
  val orientation: PreviewOrientation = PreviewOrientation.Portrait,
  val zoom: Double = 1.0,
  val hmrCount: Int = 0,
  val lastHmrPaths: List<String> = emptyList(),
  val consoleMessages: List<PreviewConsoleMessage> = emptyList(),
  val runtimeErrors: List<PreviewRuntimeError> = emptyList(),
)

private val ABSOLUTE_HTTP_URL_REGEX = Regex("^https?://[^\\s/?#]+(?:[/?#][^\\s]*)?$", RegexOption.IGNORE_CASE)

fun isValidHttpUrl(url: String): Boolean {
  if (url.isBlank()) return false
  val lower = url.lowercase()
  if (!lower.startsWith("http://") && !lower.startsWith("https://")) return false
  return ABSOLUTE_HTTP_URL_REGEX.matches(url)
}

fun withCacheBuster(
  url: String,
  timestampMs: Long = Clock.System.now().toEpochMilliseconds(),
): String {
  val separator = if ('?' in url) '&' else '?'
  return "$url$separator$PREVIEW_CACHE_BUSTER_PARAM=$timestampMs"
}

fun stripCacheBuster(url: String): String {
  if (!isValidHttpUrl(url)) return url
  val hashIndex = url.indexOf('#')
  val withoutHash = if (hashIndex >= 0) url.substring(0, hashIndex) else url
  val fragment = if (hashIndex >= 0) url.substring(hashIndex) else ""
  val queryIndex = withoutHash.indexOf('?')
  if (queryIndex < 0) return url
  val base = withoutHash.substring(0, queryIndex)
  val rawQuery = withoutHash.substring(queryIndex + 1)
  val parts = rawQuery.split('&')
  var removed = false
  val kept =
    parts.filter { part ->
      val key = part.substringBefore('=')
      if (key == PREVIEW_CACHE_BUSTER_PARAM) {
        removed = true
        false
      } else {
        true
      }
    }
  if (!removed) return url
  val rebuiltQuery = kept.filter { it.isNotEmpty() }.joinToString("&")
  return if (rebuiltQuery.isEmpty()) "$base$fragment" else "$base?$rebuiltQuery$fragment"
}

interface LivePreviewProvider {
  val name: String

  fun setUrl(url: String)

  fun getUrl(): String

  fun refresh()

  fun hmrReload(changedPaths: List<String> = emptyList())

  fun setDevice(device: DeviceFrame)

  fun setOrientation(orientation: PreviewOrientation)

  fun toggleOrientation()

  fun setZoom(zoom: Double)

  fun getState(): PreviewState

  fun navigateTo(path: String)

  fun recordNavigation(
    url: String,
    isReplace: Boolean = false,
  )

  fun back()

  fun forward()

  fun canGoBack(): Boolean

  fun canGoForward(): Boolean

  fun recordConsoleMessage(
    level: PreviewConsoleLevel,
    message: String,
    sourceUrl: String? = null,
    lineNumber: Int? = null,
    columnNumber: Int? = null,
  )

  fun recordRuntimeError(
    message: String,
    stack: String? = null,
    sourceUrl: String? = null,
    lineNumber: Int? = null,
  )

  fun clearConsole()

  fun subscribe(callback: (PreviewState) -> Unit): () -> Unit

  fun openExternal(): Boolean
}

val livePreviewKey = Key<LivePreviewProvider>("live-preview")

fun Registry.bondLivePreview(provider: LivePreviewProvider) {
  bond(livePreviewKey, provider)
}

fun Registry.livePreviewOrNull(): LivePreviewProvider? = get(livePreviewKey)

fun Registry.hasLivePreview(): Boolean = isBonded(livePreviewKey)

fun Registry.livePreview(): LivePreviewProvider =
  get(livePreviewKey)
    ?: error("Live preview provider not configured. Bond a live preview provider first.")

class IframeLivePreviewProvider(
  private val config: IframePreviewConfig = IframePreviewConfig(),
) : LivePreviewProvider {
  override val name: String = "iframe"
  private var state: PreviewState =
    PreviewState(
      url = config.defaultUrl,
      currentUrl = config.defaultUrl,
      isLoading = false,
      device = config.defaultDevice,
      error = null,
      isConnected = false,
      canGoBack = false,
      canGoForward = false,
      loadNonce = 0,
      orientation = config.defaultOrientation,
      zoom = config.defaultZoom.coerceIn(MIN_PREVIEW_ZOOM, MAX_PREVIEW_ZOOM),
    )
  private var refreshKey: Int = 0
  private val subscribers = mutableSetOf<(PreviewState) -> Unit>()
  private val history = mutableListOf<String>()
  private var historyIndex: Int = -1
  private var lastSetUrl: String? = null

  private fun pushHistory(
    url: String,
    isReplace: Boolean = false,
  ) {
    if (isReplace && historyIndex >= 0) {
      history[historyIndex] = url
      return
    }
    while (history.size > historyIndex + 1) {
      history.removeAt(history.lastIndex)
    }
    if (historyIndex >= 0 && history[historyIndex] == url) return
    history.add(url)
    historyIndex = history.lastIndex
  }

  private fun stepHistory() {
    val target = history[historyIndex]
    state =
      state.copy(
        currentUrl = target,
        canGoBack = canGoBack(),
        canGoForward = canGoForward(),
      )
    notifySubscribers()
  }

  override fun setUrl(url: String) {
    if (url == lastSetUrl) return
    lastSetUrl = url
    pushHistory(url)
    state =
      state.copy(
        url = url,
        currentUrl = url,
        isLoading = true,
        error = null,
        loadNonce = state.loadNonce + 1,
        canGoBack = canGoBack(),
        canGoForward = canGoForward(),
      )
    notifySubscribers()
  }

  override fun recordNavigation(
    url: String,
    isReplace: Boolean,
  ) {
    if (!isValidHttpUrl(url)) return
    val cleaned = stripCacheBuster(url)
    if (cleaned == state.currentUrl) return
    pushHistory(cleaned, isReplace)
    state =
      state.copy(
        currentUrl = cleaned,
        canGoBack = canGoBack(),
        canGoForward = canGoForward(),
      )
    notifySubscribers()
  }

  override fun getUrl(): String = state.url

  override fun refresh() {
    refreshKey++
    val target = state.currentUrl.ifEmpty { state.url }
    state =
      state.copy(
        url = target,
        currentUrl = target,
        isLoading = true,
        error = null,
        loadNonce = state.loadNonce + 1,
      )
    notifySubscribers()
  }

  override fun hmrReload(changedPaths: List<String>) {
    val updatedConsole =
      if (changedPaths.isEmpty()) {
        state.consoleMessages
      } else {
        appendBounded(
          state.consoleMessages,
          PreviewConsoleMessage(
            level = PreviewConsoleLevel.Info,
            message = "[hmr] updated ${changedPaths.joinToString(", ")}",
            timestampMs = config.nowMs(),
          ),
        )
      }
    state =
      state.copy(
        isConnected = true,
        error = null,
        hmrCount = state.hmrCount + 1,
        lastHmrPaths = changedPaths.toList(),
        consoleMessages = updatedConsole,
      )
    notifySubscribers()
  }

  override fun back() {
    if (historyIndex <= 0) return
    historyIndex--
    stepHistory()
  }

  override fun forward() {
    if (historyIndex >= history.lastIndex) return
    historyIndex++
    stepHistory()
  }

  override fun canGoBack(): Boolean = historyIndex > 0

  override fun canGoForward(): Boolean = historyIndex < history.lastIndex

  override fun setDevice(device: DeviceFrame) {
    val nextOrientation =
      if (previewPresetFor(device).rotatable) state.orientation else PreviewOrientation.Portrait
    state = state.copy(device = device, orientation = nextOrientation)
    notifySubscribers()
  }

  override fun setOrientation(orientation: PreviewOrientation) {
    if (!previewPresetFor(state.device).rotatable) return
    state = state.copy(orientation = orientation)
    notifySubscribers()
  }

  override fun toggleOrientation() {
    if (!previewPresetFor(state.device).rotatable) return
    state = state.copy(orientation = state.orientation.toggled())
    notifySubscribers()
  }

  override fun setZoom(zoom: Double) {
    if (!zoom.isFinite()) return
    val clamped = zoom.coerceIn(MIN_PREVIEW_ZOOM, MAX_PREVIEW_ZOOM)
    state = state.copy(zoom = clamped)
    notifySubscribers()
  }

  override fun getState(): PreviewState = state

  override fun navigateTo(path: String) {
    val base = state.url.trimEnd('/')
    val cleanPath = if (path.startsWith('/')) path else "/$path"
    setUrl("$base$cleanPath")
  }

  override fun recordConsoleMessage(
    level: PreviewConsoleLevel,
    message: String,
    sourceUrl: String?,
    lineNumber: Int?,
    columnNumber: Int?,
  ) {
    val entry =
      PreviewConsoleMessage(
        level = level,
        message = message,
        timestampMs = config.nowMs(),
        sourceUrl = sourceUrl,
        lineNumber = lineNumber,
        columnNumber = columnNumber,
      )
    state = state.copy(consoleMessages = appendBounded(state.consoleMessages, entry))
    notifySubscribers()
  }

  override fun recordRuntimeError(
    message: String,
    stack: String?,
    sourceUrl: String?,
    lineNumber: Int?,
  ) {
    val entry =
      PreviewRuntimeError(
        message = message,
        stack = stack,
        timestampMs = config.nowMs(),
        sourceUrl = sourceUrl,
        lineNumber = lineNumber,
      )
    state = state.copy(runtimeErrors = appendBounded(state.runtimeErrors, entry))
    notifySubscribers()
  }

  override fun clearConsole() {
    state = state.copy(consoleMessages = emptyList(), runtimeErrors = emptyList())
    notifySubscribers()
  }

  override fun subscribe(callback: (PreviewState) -> Unit): () -> Unit {
    subscribers.add(callback)
    return { subscribers.remove(callback) }
  }

  override fun openExternal(): Boolean {
    val target = state.currentUrl.ifEmpty { state.url }
    if (!isValidHttpUrl(target)) return false
    config.externalOpener?.invoke(target)
    return true
  }

  fun notifyLoaded() {
    state = state.copy(isLoading = false, isConnected = true, error = null)
    notifySubscribers()
  }

  fun notifyError(error: String) {
    state = state.copy(isLoading = false, error = error)
    notifySubscribers()
  }

  fun getRefreshKey(): Int = refreshKey

  fun getHistory(): List<String> = history.toList()

  private fun <T> appendBounded(
    existing: List<T>,
    item: T,
  ): List<T> {
    val max = config.maxConsoleEntries.coerceAtLeast(1)
    val next = existing + item
    return if (next.size > max) next.takeLast(max) else next
  }

  private fun notifySubscribers() {
    val snapshot = state
    for (cb in subscribers.toList()) {
      cb(snapshot)
    }
  }
}

fun createLivePreviewProvider(config: IframePreviewConfig = IframePreviewConfig()): IframeLivePreviewProvider =
  IframeLivePreviewProvider(config)
