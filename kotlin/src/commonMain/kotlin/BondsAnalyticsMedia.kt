@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.math.floor
import kotlin.math.max
import kotlin.time.Clock

// ============================================================================
// 1. @molecule/app-analytics-mixpanel
// ============================================================================

data class MixpanelOptions(
  val token: String? = null,
  val debug: Boolean = false,
  val apiHost: String = "https://api.mixpanel.com",
  val beforeSendEvents: List<(JsonObject) -> JsonObject?> = emptyList(),
  val beforeSendPeople: List<(JsonObject) -> JsonObject?> = emptyList(),
  val beforeSendGroups: List<(JsonObject) -> JsonObject?> = emptyList(),
  val onTrack: List<(eventName: String, properties: JsonObject) -> Pair<String, JsonObject>?> = emptyList(),
)

data class MixpanelRequest(
  val endpoint: String,
  val payload: JsonObject,
  val queryParams: Map<String, String> = emptyMap(),
  val compressed: Boolean = false,
)

fun interface MixpanelTransport {
  suspend fun send(request: MixpanelRequest)
}

fun scrubMixpanelReplayUrl(url: String): String {
  val queryIndex = url.indexOf('?')
  if (queryIndex < 0) return redactLogText(url)
  val base = redactLogText(url.substring(0, queryIndex))
  val fragmentIndex = url.indexOf('#', queryIndex + 1)
  val rawQuery =
    if (fragmentIndex >= 0) {
      url.substring(queryIndex + 1, fragmentIndex)
    } else {
      url.substring(queryIndex + 1)
    }
  val fragment = if (fragmentIndex >= 0) redactLogText(url.substring(fragmentIndex)) else ""
  if (rawQuery.isEmpty()) return "$base$fragment"
  val scrubbedParams =
    rawQuery.split('&').joinToString("&") { part ->
      val eq = part.indexOf('=')
      if (eq < 0) {
        part
      } else {
        val key = part.substring(0, eq)
        val value = part.substring(eq + 1)
        val scrubbed =
          if (sensitive(key)) {
            "[REDACTED]"
          } else {
            redactLogText(value)
          }
        "$key=$scrubbed"
      }
    }
  return "$base?$scrubbedParams$fragment"
}

class MixpanelAnalyticsProvider(
  val options: MixpanelOptions = MixpanelOptions(),
  private val transport: MixpanelTransport? = null,
  private val onWarn: (String) -> Unit = {},
) : AnalyticsProvider {
  val isInitialized: Boolean
  var distinctId: String? = null
    private set
  var groupId: String? = null
    private set
  private var anonymousCounter = 1
  private var anonymousId: String = "anon-1"
  private val beforeSendEventsHooks = options.beforeSendEvents.toMutableList()
  private val beforeSendPeopleHooks = options.beforeSendPeople.toMutableList()
  private val beforeSendGroupsHooks = options.beforeSendGroups.toMutableList()
  private val onTrackHooks = options.onTrack.toMutableList()

  init {
    if (options.token.isNullOrBlank()) {
      isInitialized = false
      onWarn(
        "[analytics] Mixpanel token not configured — analytics events will NOT be delivered. " +
          "Pass MixpanelOptions(token = ...) (canonical source: VITE_MIXPANEL_TOKEN) " +
          "or skip bonding the provider entirely.",
      )
    } else {
      isInitialized = true
    }
  }

  fun composeHooks(
    beforeSendEvents: ((JsonObject) -> JsonObject?)? = null,
    beforeSendPeople: ((JsonObject) -> JsonObject?)? = null,
    beforeSendGroups: ((JsonObject) -> JsonObject?)? = null,
    onTrack: ((eventName: String, properties: JsonObject) -> Pair<String, JsonObject>?)? = null,
  ) {
    if (beforeSendEvents != null) beforeSendEventsHooks += beforeSendEvents
    if (beforeSendPeople != null) beforeSendPeopleHooks += beforeSendPeople
    if (beforeSendGroups != null) beforeSendGroupsHooks += beforeSendGroups
    if (onTrack != null) onTrackHooks += onTrack
  }

  fun runOnTrackHooks(
    eventName: String,
    properties: JsonObject,
  ): Pair<String, JsonObject>? {
    var currentName = eventName
    var currentProps = properties
    for (hook in onTrackHooks) {
      val result = hook(currentName, currentProps) ?: return null
      currentName = result.first
      currentProps = result.second
    }
    if (eventName != "\$identify" && eventName != "\$create_alias") {
      return currentName to currentProps
    }
    val wrapped =
      buildJsonObject {
        put("event", JsonPrimitive(currentName))
        put("properties", currentProps)
      }
    val scrubbed = snapshotAnalyticsSdkUrls(wrapped)
    val scrubbedName = scrubbed["event"]?.jsonPrimitive?.content ?: currentName
    val scrubbedProps = scrubbed["properties"]?.jsonObject ?: currentProps
    return scrubbedName to scrubbedProps
  }

  private fun applyHooksAndScrub(
    payload: JsonObject,
    hooks: List<(JsonObject) -> JsonObject?>,
  ): JsonObject? {
    var current = payload
    for (hook in hooks) {
      current = hook(current) ?: return null
    }
    return snapshotAnalyticsSdkUrls(current)
  }

  override suspend fun identify(user: AnalyticsUser) {
    if (!isInitialized) return
    val token = options.token ?: return
    val previousAnon = anonymousId
    val identifyProps =
      buildJsonObject {
        put("token", JsonPrimitive(token))
        put("\$identified_id", JsonPrimitive(user.userId))
        put("\$anon_id", JsonPrimitive(previousAnon))
        user.traits.forEach { (k, v) -> put(k, v) }
      }
    val tracked = runOnTrackHooks("\$identify", identifyProps)
    if (tracked != null) {
      val identifyPayload =
        buildJsonObject {
          put("event", JsonPrimitive(tracked.first))
          put("properties", tracked.second)
        }
      transport?.send(MixpanelRequest(endpoint = "/track", payload = identifyPayload))
    }

    distinctId = user.userId
    val setFields =
      buildJsonObject {
        user.email?.let { put("\$email", JsonPrimitive(it)) }
        user.name?.let { put("\$name", JsonPrimitive(it)) }
        user.traits.forEach { (k, v) -> put(k, v) }
      }
    val engagePayload =
      buildJsonObject {
        put("\$token", JsonPrimitive(token))
        put("\$distinct_id", JsonPrimitive(user.userId))
        put("\$set", setFields)
      }
    val finalEngage = applyHooksAndScrub(engagePayload, beforeSendPeopleHooks) ?: return
    transport?.send(MixpanelRequest(endpoint = "/engage", payload = finalEngage))
  }

  suspend fun createAlias(
    alias: String,
    originalId: String? = distinctId ?: anonymousId,
  ) {
    if (!isInitialized) return
    val token = options.token ?: return
    val props =
      buildJsonObject {
        put("token", JsonPrimitive(token))
        put("alias", JsonPrimitive(alias))
        if (originalId != null) put("distinct_id", JsonPrimitive(originalId))
      }
    val tracked = runOnTrackHooks("\$create_alias", props) ?: return
    val payload =
      buildJsonObject {
        put("event", JsonPrimitive(tracked.first))
        put("properties", tracked.second)
      }
    transport?.send(MixpanelRequest(endpoint = "/track", payload = payload))
  }

  override suspend fun track(event: AnalyticsEvent) {
    if (!isInitialized) return
    val token = options.token ?: return
    val tracked = runOnTrackHooks(event.name, event.properties) ?: return
    val resolvedDistinctId = event.userId ?: distinctId ?: event.anonymousId ?: anonymousId
    val mergedProps =
      buildJsonObject {
        put("token", JsonPrimitive(token))
        put("distinct_id", JsonPrimitive(resolvedDistinctId))
        event.timestamp?.let { put("time", JsonPrimitive(it)) }
        tracked.second.forEach { (k, v) -> put(k, v) }
      }
    val rawPayload =
      buildJsonObject {
        put("event", JsonPrimitive(tracked.first))
        put("properties", mergedProps)
      }
    val finalPayload = applyHooksAndScrub(rawPayload, beforeSendEventsHooks) ?: return
    transport?.send(MixpanelRequest(endpoint = "/track", payload = finalPayload))
  }

  override suspend fun page(view: AnalyticsPage) {
    if (!isInitialized) return
    val props =
      buildJsonObject {
        view.name?.let { put("page_name", JsonPrimitive(it)) }
        view.category?.let { put("page_category", JsonPrimitive(it)) }
        view.url?.let { put("page_url", JsonPrimitive(it)) }
        put("page_path", JsonPrimitive(view.path))
        view.referrer?.let { put("page_referrer", JsonPrimitive(it)) }
        view.properties.forEach { (k, v) -> put(k, v) }
      }
    track(AnalyticsEvent(name = "Page View", properties = props))
  }

  override suspend fun group(
    id: String,
    traits: JsonObject,
  ) {
    if (!isInitialized) return
    val token = options.token ?: return
    groupId = id
    val groupPayload =
      buildJsonObject {
        put("\$token", JsonPrimitive(token))
        put("\$group_key", JsonPrimitive("company"))
        put("\$group_id", JsonPrimitive(id))
        put("\$set", traits)
      }
    val finalPayload = applyHooksAndScrub(groupPayload, beforeSendGroupsHooks) ?: return
    transport?.send(MixpanelRequest(endpoint = "/groups", payload = finalPayload))
  }

  suspend fun recordReplay(
    payload: JsonObject,
    queryParams: Map<String, String> = emptyMap(),
    compressed: Boolean = false,
  ) {
    if (!isInitialized) return
    val scrubbedQuery =
      queryParams.mapValues { (k, v) ->
        if (sensitive(k)) "[REDACTED]" else redactLogText(v)
      }
    val scrubbedPayload = snapshotAnalyticsSdkUrls(payload)
    transport?.send(
      MixpanelRequest(
        endpoint = "/record",
        payload = scrubbedPayload,
        queryParams = scrubbedQuery,
        compressed = compressed,
      ),
    )
  }

  override suspend fun reset() {
    if (!isInitialized) return
    distinctId = null
    groupId = null
    anonymousCounter += 1
    anonymousId = "anon-$anonymousCounter"
  }

  override suspend fun flush() = Unit
}

fun createMixpanelProvider(
  options: MixpanelOptions = MixpanelOptions(),
  transport: MixpanelTransport? = null,
  onWarn: (String) -> Unit = {},
): MixpanelAnalyticsProvider = MixpanelAnalyticsProvider(options, transport, onWarn)

// ============================================================================
// 2. @molecule/app-analytics-posthog
// ============================================================================

data class PostHogOptions(
  val apiKey: String? = null,
  val host: String = "https://us.i.posthog.com",
  val autocapture: Boolean = false,
  val beforeSend: List<(JsonObject) -> JsonObject?> = emptyList(),
  val alreadyLoaded: Boolean = false,
)

data class PostHogRequest(
  val url: String,
  val payload: JsonObject,
)

fun interface PostHogTransport {
  suspend fun send(request: PostHogRequest)
}

class PostHogAnalyticsProvider(
  val options: PostHogOptions = PostHogOptions(),
  private val transport: PostHogTransport? = null,
  private val onWarn: (String) -> Unit = {},
) : AnalyticsProvider {
  val isInitialized: Boolean
  val apiHost: String = options.host.trimEnd('/').ifBlank { "https://us.i.posthog.com" }
  var distinctId: String? = null
    private set
  private var anonymousCounter = 1
  private var anonymousId: String = "ph-anon-1"
  private val beforeSendHooks = options.beforeSend.toMutableList()
  private val captureObservers = mutableListOf<(MutableMap<String, JsonElement>) -> Unit>()

  init {
    if (options.apiKey.isNullOrBlank()) {
      isInitialized = false
      onWarn(
        "[analytics] PostHog API key not configured — analytics events will NOT be delivered. " +
          "Pass PostHogOptions(apiKey = ...) (canonical source: VITE_POSTHOG_KEY) " +
          "or skip bonding the provider entirely.",
      )
    } else {
      if (options.alreadyLoaded) {
        onWarn(
          "[analytics] PostHog is already initialized — this createPostHogProvider() call's " +
            "options (host/autocapture/etc.) will be IGNORED; the FIRST configuration wins.",
        )
      }
      isInitialized = true
    }
  }

  fun addBeforeSend(hook: (JsonObject) -> JsonObject?) {
    beforeSendHooks += hook
  }

  fun onEventCaptured(observer: (MutableMap<String, JsonElement>) -> Unit): () -> Unit {
    captureObservers += observer
    return { captureObservers.remove(observer) }
  }

  private suspend fun capture(
    eventName: String,
    properties: JsonObject,
    distinct: String = distinctId ?: anonymousId,
    timestamp: String? = null,
  ) {
    if (!isInitialized) return
    val apiKey = options.apiKey ?: return
    val rawPayload =
      buildJsonObject {
        put("api_key", JsonPrimitive(apiKey))
        put("event", JsonPrimitive(eventName))
        put("distinct_id", JsonPrimitive(distinct))
        put("properties", properties)
        if (timestamp != null) {
          put("timestamp", JsonPrimitive(timestamp))
        }
      }
    var processed: JsonObject = rawPayload
    for (hook in beforeSendHooks) {
      processed = hook(processed) ?: return
    }
    // Scrubber always runs LAST so user hooks cannot re-add credentials.
    val outbound = snapshotAnalyticsSdkUrls(processed)
    // Observers receive a detached mutable clone of the scrubbed snapshot so mutations never alter outbound.
    if (captureObservers.isNotEmpty()) {
      for (observer in captureObservers.toList()) {
        val isolatedClone = snapshotAnalyticsSdkUrls(outbound).toMutableMap()
        observer(isolatedClone)
      }
    }
    transport?.send(PostHogRequest(url = "$apiHost/capture/", payload = outbound))
  }

  override suspend fun identify(user: AnalyticsUser) {
    if (!isInitialized) return
    distinctId = user.userId
    val setProps =
      buildJsonObject {
        user.email?.let { put("email", JsonPrimitive(it)) }
        user.name?.let { put("name", JsonPrimitive(it)) }
        user.traits.forEach { (k, v) -> put(k, v) }
      }
    val props =
      buildJsonObject {
        put("\$set", setProps)
      }
    capture(eventName = "\$identify", properties = props, distinct = user.userId)
  }

  override suspend fun track(event: AnalyticsEvent) {
    if (!isInitialized) return
    val resolvedDistinct = event.userId ?: distinctId ?: event.anonymousId ?: anonymousId
    capture(
      eventName = event.name,
      properties = event.properties,
      distinct = resolvedDistinct,
      timestamp = event.timestamp,
    )
  }

  override suspend fun page(view: AnalyticsPage) {
    if (!isInitialized) return
    val props =
      buildJsonObject {
        view.url?.let { put("\$current_url", JsonPrimitive(it)) }
        put("\$pathname", JsonPrimitive(view.path))
        view.referrer?.let { put("\$referrer", JsonPrimitive(it)) }
        view.name?.let { put("page_name", JsonPrimitive(it)) }
        view.category?.let { put("page_category", JsonPrimitive(it)) }
        view.properties.forEach { (k, v) -> put(k, v) }
      }
    capture(eventName = "\$pageview", properties = props)
  }

  override suspend fun group(
    id: String,
    traits: JsonObject,
  ) {
    if (!isInitialized) return
    val props =
      buildJsonObject {
        put("\$group_type", JsonPrimitive("company"))
        put("\$group_key", JsonPrimitive(id))
        put("\$group_set", traits)
      }
    capture(eventName = "\$groupidentify", properties = props)
  }

  override suspend fun reset() {
    if (!isInitialized) return
    distinctId = null
    anonymousCounter += 1
    anonymousId = "ph-anon-$anonymousCounter"
  }

  override suspend fun flush() = Unit
}

fun createPostHogProvider(
  options: PostHogOptions = PostHogOptions(),
  transport: PostHogTransport? = null,
  onWarn: (String) -> Unit = {},
): PostHogAnalyticsProvider = PostHogAnalyticsProvider(options, transport, onWarn)

// ============================================================================
// 3. @molecule/app-audio-expo
// ============================================================================

const val EXPO_AUDIO_UPDATE_INTERVAL_MS: Long = 100L
const val EXPO_AUDIO_SOURCE_LOAD_TIMEOUT_MS: Long = 10_000L

data class ExpoPlaybackStatus(
  val isLoaded: Boolean = false,
  val playbackState: String = "idle",
  val currentTime: Double = 0.0,
  val duration: Double = 0.0,
  val playing: Boolean = false,
  val didJustFinish: Boolean = false,
)

interface ExpoAudioPlayerDriver {
  var volume: Float
  var loop: Boolean
  val duration: Double
  val currentTime: Double
  val playing: Boolean

  fun play()

  fun pause()

  suspend fun seekTo(positionSeconds: Double)

  fun replace(source: String)

  fun addStatusListener(listener: (ExpoPlaybackStatus) -> Unit): () -> Unit

  fun release()
}

interface ExpoAppStateDriver {
  val currentState: String

  fun addChangeListener(listener: (String) -> Unit): () -> Unit
}

data class ExpoAudioConfig(
  val platform: NativePlatform = NativePlatform.Android,
  val updateIntervalMs: Long = EXPO_AUDIO_UPDATE_INTERVAL_MS,
  val sourceLoadTimeoutMs: Long = EXPO_AUDIO_SOURCE_LOAD_TIMEOUT_MS,
)

private fun clampAudioSeconds(value: Double): Double = if (value.isFinite() && value > 0.0) value else 0.0

private fun clampAudioVolume(value: Float): Float = if (value.isFinite()) value.coerceIn(0f, 1f) else 0f

class ExpoAudioProvider(
  private val createNativePlayer: (initialSource: String?, updateIntervalMs: Long) -> ExpoAudioPlayerDriver,
  private val scope: CoroutineScope,
  private val appState: ExpoAppStateDriver? = null,
  val config: ExpoAudioConfig = ExpoAudioConfig(),
  private val onWarn: (String) -> Unit = {},
) : AudioCoreProvider {
  override val name: String = "expo"

  override fun createPlayer(options: AudioPlayerOptions): AudioPlayerInstance =
    ExpoAudioPlayerInstance(
      options = options,
      createNativePlayer = createNativePlayer,
      scope = scope,
      appState = appState,
      config = config,
      onWarn = onWarn,
    )
}

private class ExpoAudioPlayerInstance(
  private val options: AudioPlayerOptions,
  createNativePlayer: (initialSource: String?, updateIntervalMs: Long) -> ExpoAudioPlayerDriver,
  private val scope: CoroutineScope,
  appState: ExpoAppStateDriver?,
  private val config: ExpoAudioConfig,
  private val onWarn: (String) -> Unit,
) : AudioPlayerInstance {
  private val sources: List<String> = options.src.filter { it.isNotBlank() }
  private val player: ExpoAudioPlayerDriver = createNativePlayer(sources.firstOrNull(), config.updateIntervalMs)
  private var sourceIndex: Int = 0
  private var loadTimeoutJob: Job? = null
  private var wantsPlayback: Boolean = options.autoplay
  private var backgrounded: Boolean =
    config.platform == NativePlatform.Android && appState?.currentState == "background"
  private var ended: Boolean = false
  private var destroyed: Boolean = false
  private var playRequest: Int = 0
  private var pendingSeek: Deferred<Boolean>? = null
  private var statusUnsub: (() -> Unit)? = null
  private var appStateUnsub: (() -> Unit)? = null

  init {
    try {
      player.volume = clampAudioVolume(options.volume)
      player.loop = options.loop
      statusUnsub =
        player.addStatusListener { status ->
          handleStatus(status)
        }
      if (config.platform == NativePlatform.Android && appState != null) {
        appStateUnsub =
          appState.addChangeListener { state ->
            handleAppState(state)
          }
      }
      watchSourceLoad()
      if (wantsPlayback) play()
    } catch (t: Throwable) {
      destroyed = true
      loadTimeoutJob?.cancel()
      appStateUnsub?.invoke()
      statusUnsub?.invoke()
      player.release()
      throw t
    }
  }

  private fun seekToAsync(timeSeconds: Double): Deferred<Boolean> {
    val position = clampAudioSeconds(timeSeconds)
    val deferred = CompletableDeferred<Boolean>()
    pendingSeek = deferred
    scope.launch {
      val ok =
        try {
          player.seekTo(position)
          if (!destroyed && pendingSeek === deferred && position < clampAudioSeconds(player.duration)) {
            ended = false
          }
          true
        } catch (c: CancellationException) {
          throw c
        } catch (e: Throwable) {
          if (!destroyed) onWarn("Could not seek the Expo audio player: ${e.message}")
          false
        }
      if (pendingSeek === deferred) {
        pendingSeek = null
      }
      deferred.complete(ok)
    }
    return deferred
  }

  private fun nextSource() {
    loadTimeoutJob?.cancel()
    loadTimeoutJob = null
    val next = sources.getOrNull(sourceIndex + 1)
    if (next == null || destroyed) return
    sourceIndex += 1
    pendingSeek = null
    ended = false
    playRequest += 1
    watchSourceLoad()
    player.replace(next)
    if (wantsPlayback && !backgrounded) {
      player.play()
    }
  }

  private fun watchSourceLoad() {
    loadTimeoutJob?.cancel()
    loadTimeoutJob = null
    if (sources.getOrNull(sourceIndex + 1) != null && config.sourceLoadTimeoutMs > 0L) {
      loadTimeoutJob =
        scope.launch {
          delay(config.sourceLoadTimeoutMs)
          nextSource()
        }
    }
  }

  private fun handleStatus(status: ExpoPlaybackStatus) {
    if (destroyed) return
    if (status.playbackState == "failed" && sources.getOrNull(sourceIndex + 1) != null) {
      nextSource()
      return
    }
    if (status.isLoaded && status.playbackState != "idle") {
      loadTimeoutJob?.cancel()
      loadTimeoutJob = null
    }
    val finished = status.didJustFinish && !ended
    if (finished) {
      ended = true
      wantsPlayback = false
      playRequest += 1
    }
    options.onProgress?.invoke(clampAudioSeconds(status.currentTime), clampAudioSeconds(status.duration))
    if (finished && !destroyed) {
      options.onEnd?.invoke()
    }
  }

  private fun handleAppState(state: String) {
    if (destroyed || (state != "active" && state != "background")) return
    val nextBackgrounded = state == "background"
    if (backgrounded == nextBackgrounded) return
    backgrounded = nextBackgrounded
    if (backgrounded) {
      playRequest += 1
      if (wantsPlayback) {
        player.pause()
      }
    } else if (wantsPlayback) {
      play()
    }
  }

  override fun play() {
    if (destroyed || sources.isEmpty()) return
    wantsPlayback = true
    if (backgrounded) return
    val request = ++playRequest
    val seek = pendingSeek ?: if (ended) seekToAsync(0.0) else null
    if (seek == null) {
      player.play()
      return
    }
    scope.launch {
      val ready =
        try {
          seek.await()
        } catch (c: CancellationException) {
          throw c
        } catch (e: Throwable) {
          onWarn("Could not resume Expo audio playback after seeking: ${e.message}")
          false
        }
      if (ready && !destroyed && request == playRequest) {
        player.play()
      }
    }
  }

  override fun pause() {
    if (destroyed) return
    playRequest += 1
    wantsPlayback = false
    player.pause()
  }

  override fun stop() {
    if (destroyed) return
    playRequest += 1
    wantsPlayback = false
    player.pause()
    seekToAsync(0.0)
  }

  override fun seek(timeSeconds: Double) {
    if (destroyed) return
    seekToAsync(timeSeconds)
  }

  override fun setVolume(volume: Float) {
    if (destroyed) return
    player.volume = clampAudioVolume(volume)
  }

  override fun getVolume(): Float = if (destroyed) 0f else player.volume

  override fun getCurrentTime(): Double = if (destroyed) 0.0 else clampAudioSeconds(player.currentTime)

  override fun getDuration(): Double = if (destroyed) 0.0 else clampAudioSeconds(player.duration)

  override fun isPlaying(): Boolean = !destroyed && player.playing

  override fun destroy() {
    if (destroyed) return
    destroyed = true
    playRequest += 1
    loadTimeoutJob?.cancel()
    loadTimeoutJob = null
    try {
      appStateUnsub?.invoke()
      statusUnsub?.invoke()
    } finally {
      player.release()
    }
  }
}

fun createExpoAudioProvider(
  createNativePlayer: (initialSource: String?, updateIntervalMs: Long) -> ExpoAudioPlayerDriver,
  scope: CoroutineScope,
  appState: ExpoAppStateDriver? = null,
  config: ExpoAudioConfig = ExpoAudioConfig(),
  onWarn: (String) -> Unit = {},
): ExpoAudioProvider = ExpoAudioProvider(createNativePlayer, scope, appState, config, onWarn)

// ============================================================================
// 4. @molecule/app-audio-howler
// ============================================================================

data class HowlerConfig(
  val html5: Boolean = false,
  val volume: Float? = null,
  val progressIntervalMs: Long = 16L,
)

interface HowlerGlobalDriver {
  fun setGlobalVolume(volume: Float)

  fun getGlobalVolume(): Float
}

interface HowlInstanceDriver {
  fun play()

  fun pause()

  fun stop()

  fun seek(timeSeconds: Double)

  /** Returns null when called before load (mirrors howler.js returning the Howl instance). */
  fun readSeek(): Double?

  fun setVolume(volume: Float)

  fun getVolume(): Float

  fun duration(): Double

  fun playing(): Boolean

  fun on(
    event: String,
    handler: () -> Unit,
  )

  fun off()

  fun unload()
}

fun interface HowlFactory {
  fun create(
    src: List<String>,
    autoplay: Boolean,
    loop: Boolean,
    volume: Float,
    html5: Boolean,
  ): HowlInstanceDriver
}

class HowlerAudioProvider(
  val config: HowlerConfig = HowlerConfig(),
  private val howlFactory: HowlFactory,
  private val globalDriver: HowlerGlobalDriver? = null,
  private val scope: CoroutineScope? = null,
) : AudioCoreProvider {
  override val name: String = "howler"

  init {
    val globalVol = config.volume
    if (globalVol != null && globalVol.isFinite()) {
      globalDriver?.setGlobalVolume(clampAudioVolume(globalVol))
    }
  }

  override fun createPlayer(options: AudioPlayerOptions): AudioPlayerInstance =
    HowlerAudioPlayerInstance(
      options = options,
      config = config,
      howlFactory = howlFactory,
      scope = scope,
    )
}

private class HowlerAudioPlayerInstance(
  private val options: AudioPlayerOptions,
  private val config: HowlerConfig,
  howlFactory: HowlFactory,
  private val scope: CoroutineScope?,
) : AudioPlayerInstance {
  private val normalizedSources: List<String> = options.src.filter { it.isNotBlank() }
  private val howl: HowlInstanceDriver =
    howlFactory.create(
      src = normalizedSources,
      autoplay = options.autoplay,
      loop = options.loop,
      volume = clampAudioVolume(options.volume),
      html5 = config.html5,
    )
  private var progressJob: Job? = null
  private var destroyed: Boolean = false

  init {
    howl.on("play") { startProgress() }
    howl.on("pause") { stopProgress() }
    howl.on("stop") { stopProgress() }
    howl.on("end") {
      stopProgress()
      options.onEnd?.invoke()
    }
    howl.on("load") { emitProgress() }
  }

  private fun readCurrentTime(): Double {
    val raw = howl.readSeek()
    return if (raw != null && raw.isFinite() && raw >= 0.0) raw else 0.0
  }

  private fun emitProgress() {
    if (destroyed) return
    val dur = howl.duration()
    options.onProgress?.invoke(readCurrentTime(), if (dur.isFinite() && dur >= 0.0) dur else 0.0)
  }

  private fun startProgress() {
    if (destroyed || options.onProgress == null || progressJob != null || scope == null) return
    val interval = config.progressIntervalMs.coerceAtLeast(1L)
    progressJob =
      scope.launch {
        while (isActive && !destroyed) {
          delay(interval)
          if (destroyed) break
          emitProgress()
          if (!howl.playing()) break
        }
        progressJob = null
      }
  }

  private fun stopProgress() {
    progressJob?.cancel()
    progressJob = null
  }

  override fun play() {
    if (destroyed) return
    howl.play()
  }

  override fun pause() {
    if (destroyed) return
    howl.pause()
  }

  override fun stop() {
    if (destroyed) return
    howl.stop()
  }

  override fun seek(timeSeconds: Double) {
    if (destroyed) return
    howl.seek(clampAudioSeconds(timeSeconds))
  }

  override fun setVolume(volume: Float) {
    if (destroyed) return
    howl.setVolume(clampAudioVolume(volume))
  }

  override fun getVolume(): Float = if (destroyed) 0f else howl.getVolume()

  override fun getCurrentTime(): Double = if (destroyed) 0.0 else readCurrentTime()

  override fun getDuration(): Double {
    if (destroyed) return 0.0
    val d = howl.duration()
    return if (d.isFinite() && d >= 0.0) d else 0.0
  }

  override fun isPlaying(): Boolean = !destroyed && howl.playing()

  override fun destroy() {
    if (destroyed) return
    destroyed = true
    stopProgress()
    howl.off()
    howl.unload()
  }
}

fun createHowlerProvider(
  config: HowlerConfig = HowlerConfig(),
  howlFactory: HowlFactory,
  globalDriver: HowlerGlobalDriver? = null,
  scope: CoroutineScope? = null,
): HowlerAudioProvider = HowlerAudioProvider(config, howlFactory, globalDriver, scope)

// ============================================================================
// 5. @molecule/app-audio-recording-expo
// ============================================================================

data class ExpoAudioMode(
  val allowsRecording: Boolean = false,
  val playsInSilentMode: Boolean = false,
  val shouldPlayInBackground: Boolean = false,
)

data class ExpoRecordingStatus(
  val canRecord: Boolean = true,
  val isRecording: Boolean = false,
  val durationMillis: Double = 0.0,
  val hasError: Boolean = false,
  val error: String? = null,
  val isFinished: Boolean = false,
  val url: String? = null,
)

interface ExpoRecorderDriver {
  val uri: String?

  suspend fun prepareToRecordAsync()

  fun record()

  fun pause()

  suspend fun stop()

  fun release()

  fun getStatus(): ExpoRecordingStatus

  fun addStatusListener(listener: (ExpoRecordingStatus) -> Unit): () -> Unit
}

interface ExpoRecordingDriver {
  val platform: NativePlatform

  suspend fun requestPermissions(): Boolean

  suspend fun setAudioMode(mode: ExpoAudioMode)

  fun createRecorder(): ExpoRecorderDriver

  suspend fun readRecordingBytes(uri: String): ByteArray

  suspend fun deleteFile(
    uri: String,
    idempotent: Boolean = true,
  )
}

class ExpoRecordingMutex {
  var inUse: Boolean = false
    internal set
}

class ExpoRecordingSession internal constructor(
  private val recorder: ExpoRecorderDriver,
  private val driver: ExpoRecordingDriver,
  private val appState: ExpoAppStateDriver?,
  private val scope: CoroutineScope,
  private val restoreMode: suspend () -> Unit,
  private val onWarn: (String) -> Unit = {},
) : RecordingSession {
  private val resultDeferred = CompletableDeferred<RecordingResult>()
  override val result: Deferred<RecordingResult> = resultDeferred

  private var completionJob: Job? = null
  private var completed: Boolean = false
  private var maxDurationSeconds: Double = 0.0
  private var userPaused: Boolean = false
  private var backgrounded: Boolean = false
  private var aborted: Boolean = false
  private var nativeError: Throwable? = null
  private var nativeFinished: Boolean = false
  private var nativeUri: String? = null
  private var statusUnsub: (() -> Unit)? = null
  private var appStateUnsub: (() -> Unit)? = null

  internal fun beginRecording() {
    statusUnsub = recorder.addStatusListener { status -> onStatus(status) }
    appStateUnsub = appState?.addChangeListener { state -> onAppState(state) }
    recorder.record()
    if (!recorder.getStatus().isRecording) {
      throw IllegalStateException("Expo audio could not start the prepared recorder.")
    }
  }

  override fun getDurationSeconds(): Double {
    if (completionJob == null) {
      try {
        readDuration()
      } catch (e: Throwable) {
        fail(e)
      }
    }
    return maxDurationSeconds
  }

  override fun pause() {
    userPaused = true
    updateRecording()
  }

  override fun resume() {
    userPaused = false
    updateRecording()
  }

  override fun stop() {
    finish("stop")
  }

  override fun discard() {
    if (!completed) aborted = true
    finish("discard")
  }

  internal suspend fun discardAndAwait() {
    discard()
    completionJob?.join()
  }

  private fun onAppState(state: String) {
    if (state != "active" && state != "background") return
    backgrounded = state == "background"
    updateRecording()
  }

  private fun onStatus(status: ExpoRecordingStatus) {
    if (status.hasError) {
      fail(IllegalStateException(status.error ?: "Expo audio reported a recording error."))
    } else if (status.isFinished) {
      nativeFinished = true
      nativeUri = status.url
      finish("native")
    }
  }

  private fun fail(cause: Throwable) {
    if (nativeError == null) {
      nativeError = IllegalStateException("Expo audio recording failed.", cause)
    }
    finish("error")
  }

  private fun readDuration() {
    val millis = recorder.getStatus().durationMillis
    if (millis.isFinite() && millis >= 0.0) {
      maxDurationSeconds = max(maxDurationSeconds, millis / 1000.0)
    }
  }

  private fun updateRecording() {
    if (completionJob != null) return
    try {
      val shouldRecord = !userPaused && !backgrounded
      if (shouldRecord == recorder.getStatus().isRecording) return
      if (shouldRecord) {
        recorder.record()
      } else {
        recorder.pause()
        readDuration()
      }
    } catch (e: Throwable) {
      fail(e)
    }
  }

  private fun finish(reason: String) {
    if (completionJob != null) return
    completionJob =
      scope.launch {
        complete(reason)
      }
  }

  private suspend fun complete(reason: String) {
    val finalize = !aborted && nativeError == null
    var uri: String? = null
    var caught: Throwable? = null
    try {
      uri = recorder.uri ?: nativeUri
      if (finalize) readDuration()
    } catch (t: Throwable) {
      caught = t
    }

    // iOS always calls recorder.stop() even when paused before release().
    if (!nativeFinished && (driver.platform == NativePlatform.Ios || (reason == "stop" && finalize))) {
      try {
        recorder.stop()
        uri = recorder.uri ?: uri
      } catch (t: Throwable) {
        if (caught == null) caught = t
      }
    }

    try {
      try {
        appStateUnsub?.invoke()
      } finally {
        statusUnsub?.invoke()
      }
    } catch (t: Throwable) {
      if (caught == null) caught = t
    }

    try {
      recorder.release()
    } catch (t: Throwable) {
      if (caught == null) caught = t
    }

    restoreMode()

    val normalizedUri = if (uri != null && uri.startsWith("/")) "file://$uri" else uri
    val outcome: RecordingResult =
      try {
        if (aborted) {
          RecordingResult.Discarded
        } else {
          val err = nativeError ?: caught
          if (err != null) throw err
          val finalUri = normalizedUri ?: throw IllegalStateException("Expo audio did not return a recording file.")
          val bytes = driver.readRecordingBytes(finalUri)
          if (aborted) {
            RecordingResult.Discarded
          } else {
            val fileName = "recording-${Clock.System.now().toEpochMilliseconds()}.m4a"
            val picked =
              PickedFile(
                name = fileName,
                size = bytes.size.toLong(),
                type = "audio/mp4",
                read = { bytes },
              )
            RecordingResult.Recorded(AudioRecording(picked, floor(maxDurationSeconds).toInt()))
          }
        }
      } catch (c: CancellationException) {
        throw c
      } catch (_: Throwable) {
        if (aborted) RecordingResult.Discarded else RecordingResult.Failed(RecordingError.RecordingFailed)
      }

    if (outcome !is RecordingResult.Recorded && normalizedUri != null) {
      try {
        driver.deleteFile(normalizedUri, idempotent = true)
      } catch (t: Throwable) {
        onWarn("Could not delete unused Expo recording file: ${t.message}")
      }
    }

    completed = true
    resultDeferred.complete(outcome)
  }
}

private class DiscardedExpoRecordingSession : RecordingSession {
  override val result: Deferred<RecordingResult> = CompletableDeferred(RecordingResult.Discarded)

  override fun getDurationSeconds(): Double = 0.0

  override fun pause() = Unit

  override fun resume() = Unit

  override fun stop() = Unit

  override fun discard() = Unit
}

class ExpoRecordingProvider(
  private val driver: ExpoRecordingDriver,
  private val scope: CoroutineScope,
  private val appState: ExpoAppStateDriver? = null,
  private val mutex: ExpoRecordingMutex = ExpoRecordingMutex(),
  private val onWarn: (String) -> Unit = {},
) : RecordingProvider {
  val name: String = "expo"

  override suspend fun start(mimeType: String?): RecordingSession = startWithSignal(isAborted = { false })

  suspend fun startWithSignal(isAborted: () -> Boolean = { false }): RecordingSession {
    fun isCanceled(): Boolean = isAborted() || appState?.currentState == "background"

    if (isCanceled()) return DiscardedExpoRecordingSession()
    if (driver.platform != NativePlatform.Ios && driver.platform != NativePlatform.Android) {
      throw RecordingFailure(RecordingError.Unsupported)
    }
    if (mutex.inUse) {
      throw RecordingFailure(RecordingError.StartFailed)
    }

    mutex.inUse = true
    var modeChanged = false
    var session: ExpoRecordingSession? = null

    val restoreMode: suspend () -> Unit = {
      try {
        if (modeChanged) {
          driver.setAudioMode(ExpoAudioMode(allowsRecording = false, shouldPlayInBackground = false))
        }
      } catch (t: Throwable) {
        onWarn("Could not restore Expo playback audio mode: ${t.message}")
      } finally {
        mutex.inUse = false
      }
    }

    try {
      val granted = driver.requestPermissions()
      if (isCanceled()) {
        restoreMode()
        return DiscardedExpoRecordingSession()
      }
      if (!granted) {
        // Permission denial must NOT mutate audio mode.
        restoreMode()
        throw RecordingFailure(RecordingError.PermissionDenied)
      }

      modeChanged = true
      if (driver.platform == NativePlatform.Android) {
        driver.setAudioMode(ExpoAudioMode(shouldPlayInBackground = true))
      } else {
        driver.setAudioMode(ExpoAudioMode(playsInSilentMode = true, allowsRecording = true))
      }
      if (isCanceled()) {
        restoreMode()
        return DiscardedExpoRecordingSession()
      }

      val recorder = driver.createRecorder()
      val created = ExpoRecordingSession(recorder, driver, appState, scope, restoreMode, onWarn)
      session = created
      recorder.prepareToRecordAsync()
      if (isCanceled()) {
        created.discardAndAwait()
        return created
      }
      if (!recorder.getStatus().canRecord) {
        throw IllegalStateException("Expo audio could not prepare the recorder.")
      }
      created.beginRecording()
      return created
    } catch (c: CancellationException) {
      val existing = session
      if (existing != null) {
        existing.discardAndAwait()
      } else {
        restoreMode()
      }
      throw c
    } catch (failure: RecordingFailure) {
      throw failure
    } catch (_: Throwable) {
      val existing = session
      if (existing != null) {
        existing.discardAndAwait()
      } else {
        restoreMode()
      }
      if (isCanceled()) return existing ?: DiscardedExpoRecordingSession()
      throw RecordingFailure(RecordingError.StartFailed)
    }
  }
}

fun createExpoRecordingProvider(
  driver: ExpoRecordingDriver,
  scope: CoroutineScope,
  appState: ExpoAppStateDriver? = null,
  mutex: ExpoRecordingMutex = ExpoRecordingMutex(),
  onWarn: (String) -> Unit = {},
): ExpoRecordingProvider = ExpoRecordingProvider(driver, scope, appState, mutex, onWarn)
