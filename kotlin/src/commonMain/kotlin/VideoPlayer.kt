package dev.molecule

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.launch
import kotlin.math.floor
import kotlin.math.roundToInt

/** Video source configuration (`@molecule/app-video`). */
data class VideoSource(
  val src: String,
  val type: String? = null,
  val label: String? = null,
  val resolution: String? = null,
  val bitrate: Int? = null,
)

/** Text track kind (`@molecule/app-video`). */
enum class VideoTextTrackKind(
  val wire: String,
) {
  Subtitles("subtitles"),
  Captions("captions"),
  Descriptions("descriptions"),
  Chapters("chapters"),
  Metadata("metadata"),
}

/** Text track (captions/subtitles) configuration. */
data class VideoTextTrack(
  val kind: VideoTextTrackKind,
  val label: String,
  val language: String,
  val src: String,
  val default: Boolean = false,
)

/** Video quality level (`@molecule/app-video`, `@molecule/app-video-hls`). */
data class VideoQualityLevel(
  val id: String,
  val label: String,
  val height: Int? = null,
  val width: Int? = null,
  val bitrate: Int? = null,
  val numericId: Int? = null,
)

/** Adaptive-bitrate automatic quality level sentinel (`id = -1`, `label = "Auto"`). */
val AUTO_VIDEO_QUALITY = VideoQualityLevel(id = "-1", label = "Auto", numericId = -1)

/** Buffered time interval in seconds. */
data class VideoTimeRange(
  val start: Double,
  val end: Double,
)

/** Snapshot of current video player state. */
data class VideoPlayerState(
  val currentTime: Double = 0.0,
  val duration: Double = 0.0,
  val aspectRatio: Double? = null,
  val buffered: List<VideoTimeRange> = emptyList(),
  val playing: Boolean = false,
  val paused: Boolean = true,
  val ended: Boolean = false,
  val seeking: Boolean = false,
  val waiting: Boolean = false,
  val muted: Boolean = false,
  val volume: Double = 1.0,
  val playbackRate: Double = 1.0,
  val fullscreen: Boolean = false,
  val pip: Boolean = false,
  val quality: VideoQualityLevel? = null,
  val errorMessage: String? = null,
)

/** All 20 video player lifecycle events (`@molecule/app-video`). */
enum class VideoPlayerEvent(
  val wire: String,
) {
  Play("play"),
  Pause("pause"),
  Ended("ended"),
  TimeUpdate("timeupdate"),
  Progress("progress"),
  Seeking("seeking"),
  Seeked("seeked"),
  VolumeChange("volumechange"),
  RateChange("ratechange"),
  Waiting("waiting"),
  CanPlay("canplay"),
  CanPlayThrough("canplaythrough"),
  LoadedMetadata("loadedmetadata"),
  LoadedData("loadeddata"),
  DurationChange("durationchange"),
  Error("error"),
  FullscreenChange("fullscreenchange"),
  EnterPictureInPicture("enterpictureinpicture"),
  LeavePictureInPicture("leavepictureinpicture"),
  QualityChange("qualitychange"),
}

/** Video preload strategy. */
enum class VideoPreloadMode(
  val wire: String,
) {
  None("none"),
  Metadata("metadata"),
  Auto("auto"),
}

/** Video player control toggles. */
data class VideoControlsConfig(
  val enabled: Boolean = true,
  val playPause: Boolean = true,
  val progress: Boolean = true,
  val currentTime: Boolean = true,
  val duration: Boolean = true,
  val volume: Boolean = true,
  val mute: Boolean = true,
  val fullscreen: Boolean = true,
  val pip: Boolean = true,
  val settings: Boolean = true,
  val captions: Boolean = true,
  val quality: Boolean = true,
  val playbackRate: Boolean = true,
  val download: Boolean = false,
  val seekForward: Boolean = true,
  val seekBackward: Boolean = true,
  val seekTime: Double = 10.0,
  val playbackRates: List<Double> = listOf(0.5, 0.75, 1.0, 1.25, 1.5, 2.0),
)

/** Initialization options for creating a video player. */
data class VideoOptions(
  val sources: List<VideoSource>,
  val poster: String? = null,
  val autoplay: Boolean = false,
  val loop: Boolean = false,
  val muted: Boolean = false,
  val volume: Double = 1.0,
  val playbackRate: Double = 1.0,
  val preload: VideoPreloadMode = VideoPreloadMode.Metadata,
  val tracks: List<VideoTextTrack> = emptyList(),
  val controls: VideoControlsConfig = VideoControlsConfig(),
  val playsinline: Boolean = true,
  val aspectRatio: String? = null,
  val fluid: Boolean = false,
  val fill: Boolean = false,
  val language: String? = null,
  val keyboard: Boolean = true,
  val clickToPlay: Boolean = true,
  val doubleClickFullscreen: Boolean = true,
  val hideControlsDelay: Long = 3000L,
)

/** Live video player instance contract (`@molecule/app-video`). */
interface VideoPlayerInstance {
  suspend fun play()

  fun pause()

  fun togglePlay()

  fun stop()

  fun seek(time: Double)

  fun seekForward(seconds: Double? = null)

  fun seekBackward(seconds: Double? = null)

  fun getCurrentTime(): Double

  fun getDuration(): Double

  fun getBuffered(): List<VideoTimeRange>

  fun setVolume(volume: Double)

  fun getVolume(): Double

  fun mute()

  fun unmute()

  fun toggleMute()

  fun isMuted(): Boolean

  fun setPlaybackRate(rate: Double)

  fun getPlaybackRate(): Double

  fun getQualityLevels(): List<VideoQualityLevel>

  fun setQuality(level: VideoQualityLevel)

  fun setQualityById(id: String)

  fun setQualityByIndex(index: Int)

  fun getQuality(): VideoQualityLevel?

  suspend fun enterFullscreen()

  suspend fun exitFullscreen()

  suspend fun toggleFullscreen()

  fun isFullscreen(): Boolean

  suspend fun enterPip()

  suspend fun exitPip()

  suspend fun togglePip()

  fun isPip(): Boolean

  fun load(
    sources: List<VideoSource>,
    poster: String? = null,
  )

  fun getSource(): VideoSource?

  fun getState(): VideoPlayerState

  fun on(
    event: VideoPlayerEvent,
    handler: (Any?) -> Unit,
  ): () -> Unit

  fun off(
    event: VideoPlayerEvent,
    handler: (Any?) -> Unit,
  )

  fun getTextTracks(): List<VideoTextTrack>

  fun setTextTrack(language: String?)

  fun getActiveTextTrack(): VideoTextTrack?

  fun showControls()

  fun hideControls()

  fun areControlsVisible(): Boolean

  fun destroy()
}

/** Video provider capabilities and player factory (`@molecule/app-video`). */
interface VideoProvider {
  fun getName(): String

  fun isLoaded(): Boolean

  fun getSupportedFormats(): List<String>

  fun supportsHls(): Boolean

  fun supportsDash(): Boolean

  fun createPlayer(options: VideoOptions): VideoPlayerInstance
}

/** Registry bond key for `@molecule/app-video`. */
val videoKey = Key<VideoProvider>("video")

/** Registry bond key for `@molecule/app-video/native`. */
val nativeVideoKey = Key<VideoProvider>("video-native")

/** Returns the bonded video provider, auto-bonding [NativeVideoProvider] if unbonded. */
fun Registry.videoProvider(): VideoProvider = get(videoKey) ?: NativeVideoProvider().also { bond(videoKey, it) }

/** Returns the bonded video provider without fallback, throwing if unbonded. */
fun Registry.requireVideoProvider(): VideoProvider = get(videoKey) ?: error("No video provider has been bonded.")

private val HLS_MIME_TYPES = setOf("application/x-mpegurl", "application/vnd.apple.mpegurl")
private val HLS_URL_REGEX = Regex("""\.m3u8(\?|#|$)""", RegexOption.IGNORE_CASE)

/** Formats a duration in seconds as `H:MM:SS` (>= 1 hour) or `M:SS` (`0:00` for invalid/negative). */
fun formatTime(seconds: Double): String {
  if (!seconds.isFinite() || seconds < 0.0) return "0:00"
  val total = floor(seconds).toLong()
  val hours = total / 3600L
  val minutes = (total % 3600L) / 60L
  val secs = total % 60L
  return if (hours > 0L) {
    "$hours:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}"
  } else {
    "$minutes:${secs.toString().padStart(2, '0')}"
  }
}

/** Parses `H:MM:SS`, `M:SS`, or `S` into total seconds (returns `0.0` if unparseable). */
fun parseTime(time: String): Double {
  val trimmed = time.trim()
  if (trimmed.isEmpty()) return 0.0
  val parts = trimmed.split(':').map { it.trim().toDoubleOrNull()?.takeIf { n -> n.isFinite() } ?: return 0.0 }
  return when (parts.size) {
    3 -> parts[0] * 3600.0 + parts[1] * 60.0 + parts[2]
    2 -> parts[0] * 60.0 + parts[1]
    1 -> parts[0]
    else -> 0.0
  }
}

/** Infers the MIME type of a video URL by extension (MP4, WebM, Ogg, HLS `.m3u8`, DASH `.mpd`). */
fun getVideoType(url: String): String? {
  val clean = url.substringBefore('?').substringBefore('#')
  val dot = clean.lastIndexOf('.')
  if (dot < 0 || dot == clean.lastIndex) return null
  return when (clean.substring(dot + 1).lowercase()) {
    "mp4" -> "video/mp4"
    "webm" -> "video/webm"
    "ogg", "ogv" -> "video/ogg"
    "m3u8" -> "application/x-mpegURL"
    "mpd" -> "application/dash+xml"
    else -> null
  }
}

/** True when a [VideoSource] is an HLS stream by MIME type or `.m3u8` URL. */
fun isHlsVideoSource(source: VideoSource): Boolean {
  val mime =
    source.type
      ?.substringBefore(';')
      ?.trim()
      ?.lowercase()
  return (mime != null && mime in HLS_MIME_TYPES) || HLS_URL_REGEX.containsMatchIn(source.src)
}

/** Parsed HLS variant stream from an `#EXT-X-STREAM-INF` entry. */
data class HlsVariantStream(
  val uri: String,
  val bandwidth: Int,
  val averageBandwidth: Int? = null,
  val width: Int? = null,
  val height: Int? = null,
  val codecs: String? = null,
  val frameRate: Double? = null,
  val name: String? = null,
)

/** Parsed HLS master playlist with variant streams and subtitle tracks. */
data class HlsManifest(
  val variants: List<HlsVariantStream> = emptyList(),
  val subtitleTracks: List<VideoTextTrack> = emptyList(),
) {
  fun toQualityLevels(): List<VideoQualityLevel> =
    variants.mapIndexed { index, variant ->
      VideoQualityLevel(
        id = index.toString(),
        label = variant.name ?: variant.height?.let { "${it}p" } ?: "Level ${index + 1}",
        height = variant.height,
        width = variant.width,
        bitrate = ((variant.bandwidth + 500) / 1000).takeIf { variant.bandwidth > 0 },
        numericId = index,
      )
    }
}

private fun parseHlsAttributes(raw: String): Map<String, String> {
  val result = linkedMapOf<String, String>()
  var i = 0
  while (i < raw.length) {
    while (i < raw.length && (raw[i] == ',' || raw[i] == ' ')) i++
    val keyStart = i
    while (i < raw.length && raw[i] != '=' && raw[i] != ',') i++
    val key = raw.substring(keyStart, i).trim()
    if (i >= raw.length || raw[i] != '=') {
      i++
      continue
    }
    i++ // skip '='
    val value =
      if (i < raw.length && raw[i] == '"') {
        i++
        val start = i
        while (i < raw.length && raw[i] != '"') i++
        val v = raw.substring(start, i)
        if (i < raw.length && raw[i] == '"') i++
        v
      } else {
        val start = i
        while (i < raw.length && raw[i] != ',') i++
        raw.substring(start, i).trim()
      }
    if (key.isNotEmpty()) result[key] = value
  }
  return result
}

private fun resolveHlsUri(
  uri: String,
  baseUrl: String?,
): String {
  if (baseUrl == null || uri.startsWith("http://", ignoreCase = true) || uri.startsWith("https://", ignoreCase = true)) {
    return uri
  }
  val cleanBase = baseUrl.substringBefore('?').substringBefore('#')
  if (uri.startsWith("/")) {
    val schemeEnd = cleanBase.indexOf("://")
    if (schemeEnd >= 0) {
      val hostEnd = cleanBase.indexOf('/', schemeEnd + 3)
      val origin = if (hostEnd >= 0) cleanBase.substring(0, hostEnd) else cleanBase
      return origin + uri
    }
    return uri
  }
  val slash = cleanBase.lastIndexOf('/')
  return if (slash >= 0) cleanBase.substring(0, slash + 1) + uri else uri
}

/** Parses an HLS `#EXTM3U` master playlist into variant streams and subtitle tracks. */
fun parseHlsMasterPlaylist(
  manifest: String,
  baseUrl: String? = null,
): HlsManifest {
  val lines =
    manifest
      .removePrefix("\uFEFF")
      .replace("\r\n", "\n")
      .replace('\r', '\n')
      .lines()
      .map { it.trim() }
      .filter { it.isNotEmpty() }
  if (lines.firstOrNull() != "#EXTM3U") return HlsManifest()

  val variants = mutableListOf<HlsVariantStream>()
  val subtitles = mutableListOf<VideoTextTrack>()
  var pendingStreamAttrs: Map<String, String>? = null

  for (line in lines) {
    when {
      line.startsWith("#EXT-X-MEDIA:") -> {
        val attrs = parseHlsAttributes(line.removePrefix("#EXT-X-MEDIA:"))
        val type = attrs["TYPE"]?.uppercase()
        if (type == "SUBTITLES" || type == "CLOSED-CAPTIONS") {
          val lang = attrs["LANGUAGE"] ?: "und"
          val name = attrs["NAME"] ?: lang
          val uri = attrs["URI"]?.let { resolveHlsUri(it, baseUrl) } ?: ""
          val kind = if (type == "CLOSED-CAPTIONS") VideoTextTrackKind.Captions else VideoTextTrackKind.Subtitles
          subtitles.add(
            VideoTextTrack(
              kind = kind,
              label = name,
              language = lang,
              src = uri,
              default = attrs["DEFAULT"].equals("YES", ignoreCase = true),
            ),
          )
        }
      }
      line.startsWith("#EXT-X-STREAM-INF:") -> {
        pendingStreamAttrs = parseHlsAttributes(line.removePrefix("#EXT-X-STREAM-INF:"))
      }
      !line.startsWith("#") && pendingStreamAttrs != null -> {
        val attrs = pendingStreamAttrs
        pendingStreamAttrs = null
        val bandwidth = attrs["BANDWIDTH"]?.toIntOrNull() ?: 0
        val avgBandwidth = attrs["AVERAGE-BANDWIDTH"]?.toIntOrNull()
        val resParts = attrs["RESOLUTION"]?.lowercase()?.split('x')
        val width = resParts?.getOrNull(0)?.toIntOrNull()
        val height = resParts?.getOrNull(1)?.toIntOrNull()
        variants.add(
          HlsVariantStream(
            uri = resolveHlsUri(line, baseUrl),
            bandwidth = bandwidth,
            averageBandwidth = avgBandwidth,
            width = width,
            height = height,
            codecs = attrs["CODECS"],
            frameRate = attrs["FRAME-RATE"]?.toDoubleOrNull(),
            name = attrs["NAME"],
          ),
        )
      }
    }
  }
  return HlsManifest(variants = variants, subtitleTracks = subtitles)
}

/** Selects the highest quality level fitting within `bandwidthKbps * safetyFactor` (or lowest fallback). */
fun selectAdaptiveBitrateLevel(
  levels: List<VideoQualityLevel>,
  bandwidthKbps: Int,
  safetyFactor: Double = 0.85,
): VideoQualityLevel? {
  val concrete = levels.filter { (it.numericId ?: 0) >= 0 }
  if (concrete.isEmpty()) return null
  val budget = (bandwidthKbps * safetyFactor.coerceIn(0.1, 1.0)).roundToInt()
  val sorted = concrete.sortedBy { it.bitrate ?: Int.MAX_VALUE }
  return sorted.lastOrNull { (it.bitrate ?: 0) <= budget } ?: sorted.first()
}

private fun safeVideoSeconds(value: Double): Double = if (value.isFinite() && value >= 0.0) value else 0.0

/** Native multiplatform video player instance (`@molecule/app-video`). */
open class NativeVideoPlayerInstance(
  options: VideoOptions,
) : VideoPlayerInstance {
  private val listeners = linkedMapOf<VideoPlayerEvent, MutableList<(Any?) -> Unit>>()
  protected var sources: List<VideoSource> = options.sources
  protected var activeSourceIndex: Int = 0
  protected var posterUrl: String? = options.poster
  protected var currentTimeSec: Double = 0.0
  protected var durationSec: Double = 0.0
  protected var aspectRatioVal: Double? = parseAspectRatio(options.aspectRatio)
  protected var bufferedRanges: List<VideoTimeRange> = emptyList()
  protected var playingState: Boolean = false
  protected var endedState: Boolean = false
  protected var seekingState: Boolean = false
  protected var waitingState: Boolean = false
  protected var mutedState: Boolean = options.muted
  protected var volumeLevel: Double = options.volume.coerceIn(0.0, 1.0)
  protected var rate: Double = if (options.playbackRate.isFinite() && options.playbackRate > 0.0) options.playbackRate else 1.0
  protected var fullscreenState: Boolean = false
  protected var pipState: Boolean = false
  protected var loopPlayback: Boolean = options.loop
  protected var controlsVisible: Boolean = options.controls.enabled
  protected val defaultSeekStep: Double = options.controls.seekTime.takeIf { it.isFinite() && it > 0.0 } ?: 10.0
  protected var tracks: List<VideoTextTrack> = options.tracks
  protected var activeTrackLanguage: String? = options.tracks.firstOrNull { it.default }?.language
  protected var lastErrorMessage: String? = null
  protected var destroyed: Boolean = false

  protected fun emit(
    event: VideoPlayerEvent,
    data: Any? = null,
  ) {
    val handlers = listeners[event]?.toList() ?: return
    for (handler in handlers) {
      handler(data)
    }
  }

  /** Simulates media metadata arrival (duration, dimensions) for tests and adapters. */
  fun updateMediaMetadata(
    duration: Double,
    aspectRatio: Double? = null,
  ) {
    if (destroyed) return
    durationSec = safeVideoSeconds(duration)
    if (aspectRatio != null && aspectRatio.isFinite() && aspectRatio > 0.0) {
      aspectRatioVal = aspectRatio
    }
    emit(VideoPlayerEvent.LoadedMetadata)
    emit(VideoPlayerEvent.DurationChange, durationSec)
    emit(VideoPlayerEvent.CanPlay)
  }

  /** Simulates playback clock advancement and end-of-stream handling. */
  fun advanceTime(newTime: Double) {
    if (destroyed || !newTime.isFinite()) return
    val clamped = if (durationSec > 0.0) safeVideoSeconds(newTime).coerceAtMost(durationSec) else safeVideoSeconds(newTime)
    currentTimeSec = clamped
    emit(VideoPlayerEvent.TimeUpdate, currentTimeSec)
    if (durationSec > 0.0 && clamped >= durationSec) {
      if (loopPlayback) {
        currentTimeSec = 0.0
        emit(VideoPlayerEvent.TimeUpdate, 0.0)
      } else if (!endedState) {
        endedState = true
        playingState = false
        emit(VideoPlayerEvent.Pause)
        emit(VideoPlayerEvent.Ended)
      }
    }
  }

  /** Updates buffered ranges and emits [VideoPlayerEvent.Progress]. */
  fun updateBuffered(ranges: List<VideoTimeRange>) {
    if (destroyed) return
    bufferedRanges = ranges
    emit(VideoPlayerEvent.Progress, bufferedRanges)
  }

  /** Updates waiting/buffering flag. */
  fun setWaiting(waiting: Boolean) {
    if (destroyed) return
    waitingState = waiting
    if (waiting) emit(VideoPlayerEvent.Waiting) else emit(VideoPlayerEvent.CanPlay)
  }

  protected open fun hasActiveMedia(): Boolean = sources.isNotEmpty()

  protected fun startPlayback() {
    if (destroyed || !hasActiveMedia()) return
    if (endedState) {
      currentTimeSec = 0.0
      endedState = false
    }
    if (!playingState) {
      playingState = true
      emit(VideoPlayerEvent.Play)
    }
  }

  override suspend fun play() {
    startPlayback()
  }

  override fun pause() {
    if (destroyed) return
    if (playingState) {
      playingState = false
      emit(VideoPlayerEvent.Pause)
    }
  }

  override fun togglePlay() {
    if (playingState) pause() else startPlayback()
  }

  override fun stop() {
    if (destroyed) return
    pause()
    currentTimeSec = 0.0
    endedState = false
    emit(VideoPlayerEvent.TimeUpdate, 0.0)
  }

  override fun seek(time: Double) {
    if (destroyed || !time.isFinite()) return
    val target = if (durationSec > 0.0) safeVideoSeconds(time).coerceAtMost(durationSec) else safeVideoSeconds(time)
    if (durationSec == 0.0 || target < durationSec) endedState = false
    seekingState = true
    emit(VideoPlayerEvent.Seeking, target)
    currentTimeSec = target
    emit(VideoPlayerEvent.TimeUpdate, target)
    seekingState = false
    emit(VideoPlayerEvent.Seeked, target)
  }

  override fun seekForward(seconds: Double?) {
    seek(currentTimeSec + (seconds ?: defaultSeekStep))
  }

  override fun seekBackward(seconds: Double?) {
    seek(currentTimeSec - (seconds ?: defaultSeekStep))
  }

  override fun getCurrentTime(): Double = currentTimeSec

  override fun getDuration(): Double = durationSec

  override fun getBuffered(): List<VideoTimeRange> = bufferedRanges

  override fun setVolume(volume: Double) {
    if (destroyed || !volume.isFinite()) return
    volumeLevel = volume.coerceIn(0.0, 1.0)
    emit(VideoPlayerEvent.VolumeChange, volumeLevel)
  }

  override fun getVolume(): Double = volumeLevel

  override fun mute() {
    if (destroyed || mutedState) return
    mutedState = true
    emit(VideoPlayerEvent.VolumeChange, volumeLevel)
  }

  override fun unmute() {
    if (destroyed || !mutedState) return
    mutedState = false
    emit(VideoPlayerEvent.VolumeChange, volumeLevel)
  }

  override fun toggleMute() {
    if (mutedState) unmute() else mute()
  }

  override fun isMuted(): Boolean = mutedState

  override fun setPlaybackRate(rate: Double) {
    if (destroyed || !rate.isFinite() || rate <= 0.0) return
    this.rate = rate
    emit(VideoPlayerEvent.RateChange, rate)
  }

  override fun getPlaybackRate(): Double = rate

  protected fun sourceToQuality(
    source: VideoSource,
    index: Int,
  ): VideoQualityLevel =
    VideoQualityLevel(
      id = index.toString(),
      label = source.label ?: source.resolution ?: "Source ${index + 1}",
      bitrate = source.bitrate,
      numericId = index,
    )

  override fun getQualityLevels(): List<VideoQualityLevel> = sources.mapIndexed { idx, src -> sourceToQuality(src, idx) }

  override fun setQuality(level: VideoQualityLevel) {
    val idx = level.numericId ?: level.id.toIntOrNull()
    if (idx != null) {
      setQualityByIndex(idx)
    } else {
      setQualityById(level.label)
    }
  }

  override fun setQualityById(id: String) {
    val numeric = id.toIntOrNull()
    if (numeric != null) {
      setQualityByIndex(numeric)
      return
    }
    val found = sources.indexOfFirst { it.label == id || it.resolution == id }
    if (found >= 0) setQualityByIndex(found)
  }

  override fun setQualityByIndex(index: Int) {
    if (destroyed || index !in sources.indices || index == activeSourceIndex) return
    val preservedTime = currentTimeSec
    val wasPlaying = playingState
    activeSourceIndex = index
    currentTimeSec = preservedTime
    playingState = wasPlaying
    emit(VideoPlayerEvent.QualityChange, sourceToQuality(sources[index], index))
  }

  override fun getQuality(): VideoQualityLevel? = sources.getOrNull(activeSourceIndex)?.let { sourceToQuality(it, activeSourceIndex) }

  override suspend fun enterFullscreen() {
    if (destroyed || fullscreenState) return
    fullscreenState = true
    emit(VideoPlayerEvent.FullscreenChange, true)
  }

  override suspend fun exitFullscreen() {
    if (destroyed || !fullscreenState) return
    fullscreenState = false
    emit(VideoPlayerEvent.FullscreenChange, false)
  }

  override suspend fun toggleFullscreen() {
    if (fullscreenState) exitFullscreen() else enterFullscreen()
  }

  override fun isFullscreen(): Boolean = fullscreenState

  override suspend fun enterPip() {
    if (destroyed || pipState) return
    pipState = true
    emit(VideoPlayerEvent.EnterPictureInPicture)
  }

  override suspend fun exitPip() {
    if (destroyed || !pipState) return
    pipState = false
    emit(VideoPlayerEvent.LeavePictureInPicture)
  }

  override suspend fun togglePip() {
    if (pipState) exitPip() else enterPip()
  }

  override fun isPip(): Boolean = pipState

  override fun load(
    sources: List<VideoSource>,
    poster: String?,
  ) {
    if (destroyed) return
    this.sources = sources
    this.activeSourceIndex = 0
    this.posterUrl = poster
    this.currentTimeSec = 0.0
    this.endedState = false
    this.lastErrorMessage = null
  }

  override fun getSource(): VideoSource? = sources.getOrNull(activeSourceIndex)

  override fun getState(): VideoPlayerState =
    VideoPlayerState(
      currentTime = currentTimeSec,
      duration = durationSec,
      aspectRatio = aspectRatioVal,
      buffered = bufferedRanges,
      playing = playingState && !endedState,
      paused = !playingState || endedState,
      ended = endedState,
      seeking = seekingState,
      waiting = waitingState,
      muted = mutedState,
      volume = volumeLevel,
      playbackRate = rate,
      fullscreen = fullscreenState,
      pip = pipState,
      quality = getQuality(),
      errorMessage = lastErrorMessage,
    )

  override fun on(
    event: VideoPlayerEvent,
    handler: (Any?) -> Unit,
  ): () -> Unit {
    val list = listeners.getOrPut(event) { mutableListOf() }
    if (handler !in list) list.add(handler)
    return { off(event, handler) }
  }

  override fun off(
    event: VideoPlayerEvent,
    handler: (Any?) -> Unit,
  ) {
    listeners[event]?.remove(handler)
  }

  override fun getTextTracks(): List<VideoTextTrack> = tracks

  override fun setTextTrack(language: String?) {
    activeTrackLanguage = if (language == null) null else tracks.firstOrNull { it.language == language }?.language
  }

  override fun getActiveTextTrack(): VideoTextTrack? = activeTrackLanguage?.let { lang -> tracks.firstOrNull { it.language == lang } }

  override fun showControls() {
    controlsVisible = true
  }

  override fun hideControls() {
    controlsVisible = false
  }

  override fun areControlsVisible(): Boolean = controlsVisible

  override fun destroy() {
    if (destroyed) return
    destroyed = true
    playingState = false
    listeners.clear()
  }

  companion object {
    private fun parseAspectRatio(raw: String?): Double? {
      if (raw.isNullOrBlank()) return null
      val parts = raw.split(':').mapNotNull { it.trim().toDoubleOrNull()?.takeIf { n -> n.isFinite() && n > 0.0 } }
      if (parts.size == 2 && ':' in raw) {
        return parts[0] / parts[1]
      }
      return raw.toDoubleOrNull()?.takeIf { it.isFinite() && it > 0.0 }
    }
  }
}

/** Default native video provider (`@molecule/app-video`). */
class NativeVideoProvider : VideoProvider {
  override fun getName(): String = "native"

  override fun isLoaded(): Boolean = true

  override fun getSupportedFormats(): List<String> = listOf("video/mp4", "video/webm", "video/ogg")

  override fun supportsHls(): Boolean = false

  override fun supportsDash(): Boolean = false

  override fun createPlayer(options: VideoOptions): VideoPlayerInstance = NativeVideoPlayerInstance(options)
}

/** Expo video player instance with generation tracking, auto-fallback, and surface-gated PiP (`@molecule/app-video-expo`). */
class ExpoVideoPlayerInstance(
  options: VideoOptions,
) : NativeVideoPlayerInstance(options) {
  private var surfaceMounted: Boolean = false
  private var generation: Int = 0
  private var loadingGeneration: Int = 0
  private var loadedGeneration: Int = 0
  private var playRequested: Boolean = options.autoplay
  private var hasLoaded: Boolean = false

  init {
    if (sources.isNotEmpty() && (options.preload != VideoPreloadMode.None || playRequested)) {
      beginReplace(0)
    }
  }

  /** Returns the current load generation counter (monotonic across replacements). */
  fun currentGeneration(): Int = generation

  /** Mounts or unmounts the native video view surface (required before PiP transitions). */
  fun setSurfaceMounted(mounted: Boolean) {
    surfaceMounted = mounted
  }

  /** Current poster URL (cleared automatically on first frame render). */
  fun activePoster(): String? = posterUrl

  private fun beginReplace(
    nextIndex: Int,
    resumeTime: Double = 0.0,
  ) {
    val req = ++generation
    activeSourceIndex = nextIndex
    lastErrorMessage = null
    endedState = false
    hasLoaded = true
    loadingGeneration = req
    loadedGeneration = req
    currentTimeSec = safeVideoSeconds(resumeTime)
    if (playRequested && sources.getOrNull(nextIndex) != null) {
      startPlayback()
    }
  }

  /** Simulates native `playingChange` event, guarding against stale generations and buffering stalls. */
  fun notifyNativePlayingChange(
    isPlaying: Boolean,
    eventGeneration: Int = loadingGeneration,
  ) {
    if (destroyed || eventGeneration != generation) return
    if (!isPlaying && playRequested && waitingState) return
    if (playingState == isPlaying) return
    playingState = isPlaying
    emit(if (isPlaying) VideoPlayerEvent.Play else VideoPlayerEvent.Pause)
  }

  /** Simulates native first frame render (hides poster and emits `LoadedData`). */
  fun notifyFirstFrameRender(eventGeneration: Int = loadingGeneration) {
    if (destroyed || eventGeneration != generation) return
    posterUrl = null
    emit(VideoPlayerEvent.LoadedData)
  }

  /** Simulates a source playback failure; automatically falls back to the next source before emitting `Error`. */
  fun notifySourceFailure(
    message: String,
    eventGeneration: Int = loadingGeneration,
  ) {
    if (destroyed || eventGeneration != generation || lastErrorMessage != null) return
    if (activeSourceIndex + 1 < sources.size) {
      beginReplace(activeSourceIndex + 1)
      return
    }
    playRequested = false
    if (playingState) {
      playingState = false
      emit(VideoPlayerEvent.Pause)
    }
    lastErrorMessage = message
    emit(VideoPlayerEvent.Error, message)
  }

  override suspend fun play() {
    if (destroyed || sources.getOrNull(activeSourceIndex) == null) return
    playRequested = true
    if (!hasLoaded || lastErrorMessage != null) {
      beginReplace(if (lastErrorMessage != null) 0 else activeSourceIndex)
      return
    }
    if (endedState) currentTimeSec = 0.0
    endedState = false
    if (loadedGeneration == generation) startPlayback()
  }

  override fun pause() {
    playRequested = false
    super.pause()
  }

  override fun togglePlay() {
    if (playRequested || playingState) {
      pause()
    } else {
      playRequested = true
      if (!hasLoaded || lastErrorMessage != null) {
        beginReplace(if (lastErrorMessage != null) 0 else activeSourceIndex)
      } else {
        startPlayback()
      }
    }
  }

  override fun load(
    sources: List<VideoSource>,
    poster: String?,
  ) {
    if (destroyed) return
    this.sources = sources
    this.posterUrl = poster
    beginReplace(0)
  }

  override fun setQualityByIndex(index: Int) {
    if (destroyed || index !in sources.indices || index == activeSourceIndex) return
    val preservedTime = currentTimeSec
    beginReplace(index, preservedTime)
    emit(VideoPlayerEvent.QualityChange, sourceToQuality(sources[index], index))
  }

  override suspend fun enterPip() {
    check(surfaceMounted) { "Mount the video view before changing its presentation." }
    super.enterPip()
  }

  override suspend fun exitPip() {
    check(surfaceMounted) { "Mount the video view before changing its presentation." }
    super.exitPip()
  }
}

/** Expo video provider (`@molecule/app-video-expo`). */
class ExpoVideoProvider(
  val platform: NativePlatform = NativePlatform.Ios,
) : VideoProvider {
  override fun getName(): String = "expo-video"

  override fun isLoaded(): Boolean = true

  override fun getSupportedFormats(): List<String> =
    buildList {
      add("video/mp4")
      add("application/x-mpegurl")
      if (platform == NativePlatform.Android) add("application/dash+xml")
    }

  override fun supportsHls(): Boolean = true

  override fun supportsDash(): Boolean = platform == NativePlatform.Android

  override fun createPlayer(options: VideoOptions): ExpoVideoPlayerInstance = ExpoVideoPlayerInstance(options)
}

/** HLS video player instance with manifest parsing and adaptive bitrate selection (`@molecule/app-video-hls`). */
class HlsVideoPlayerInstance(
  options: VideoOptions,
  private val nativeHlsSupported: Boolean = false,
  private val manifestLoader: ((String) -> String?)? = null,
) : NativeVideoPlayerInstance(options.copy(sources = options.sources.filterNot { isHlsVideoSource(it) })) {
  private var hlsSource: VideoSource? = null
  private var hlsActive: Boolean = false
  private var hlsLevels: List<VideoQualityLevel> = emptyList()
  private var currentHlsLevel: Int = -1
  private var adaptiveSelectedLevel: VideoQualityLevel? = null

  init {
    val initialHls = options.sources.firstOrNull { isHlsVideoSource(it) }
    if (initialHls != null) attachHls(initialHls)
  }

  override fun hasActiveMedia(): Boolean = hlsSource != null || sources.isNotEmpty()

  private fun attachHls(source: VideoSource) {
    hlsSource = source
    if (nativeHlsSupported) {
      hlsActive = false
      hlsLevels = emptyList()
      currentHlsLevel = -1
      adaptiveSelectedLevel = null
      return
    }
    hlsActive = true
    currentHlsLevel = -1
    val rawManifest = manifestLoader?.invoke(source.src)
    if (rawManifest != null) {
      applyManifest(rawManifest, source.src)
    } else {
      hlsLevels = emptyList()
      adaptiveSelectedLevel = null
    }
  }

  private fun detachHls() {
    hlsActive = false
    hlsSource = null
    hlsLevels = emptyList()
    currentHlsLevel = -1
    adaptiveSelectedLevel = null
  }

  /** Loads and parses an HLS master playlist string into adaptive quality levels and subtitle tracks. */
  fun loadManifest(
    manifestText: String,
    baseUrl: String? = hlsSource?.src,
  ): HlsManifest {
    val parsed = applyManifest(manifestText, baseUrl)
    emit(VideoPlayerEvent.LoadedMetadata, parsed)
    return parsed
  }

  private fun applyManifest(
    manifestText: String,
    baseUrl: String?,
  ): HlsManifest {
    val parsed = parseHlsMasterPlaylist(manifestText, baseUrl)
    hlsActive = true
    hlsLevels = parsed.toQualityLevels()
    if (parsed.subtitleTracks.isNotEmpty()) {
      tracks = tracks + parsed.subtitleTracks
      if (activeTrackLanguage == null) {
        activeTrackLanguage = parsed.subtitleTracks.firstOrNull { it.default }?.language
      }
    }
    return parsed
  }

  /** Whether hls.js adaptive streaming is currently attached (false on native Safari HLS or MP4 fallback). */
  fun isHlsAttached(): Boolean = hlsActive

  /** Returns the currently selected adaptive level when in Auto mode, or the locked level. */
  fun adaptToBandwidth(
    bandwidthKbps: Int,
    safetyFactor: Double = 0.85,
  ): VideoQualityLevel? {
    if (!hlsActive) return getQuality()
    if (currentHlsLevel >= 0) return hlsLevels.getOrNull(currentHlsLevel)
    val chosen = selectAdaptiveBitrateLevel(hlsLevels, bandwidthKbps, safetyFactor)
    if (chosen != null && chosen != adaptiveSelectedLevel) {
      adaptiveSelectedLevel = chosen
      emit(VideoPlayerEvent.QualityChange, chosen)
    }
    return chosen
  }

  override fun load(
    sources: List<VideoSource>,
    poster: String?,
  ) {
    if (destroyed) return
    detachHls()
    val nextHls = sources.firstOrNull { isHlsVideoSource(it) }
    val nextNative = sources.filterNot { isHlsVideoSource(it) }
    super.load(nextNative, poster)
    if (nextHls != null) attachHls(nextHls)
  }

  override fun getSource(): VideoSource? = hlsSource ?: super.getSource()

  override fun getQualityLevels(): List<VideoQualityLevel> =
    if (hlsActive) listOf(AUTO_VIDEO_QUALITY) + hlsLevels else super.getQualityLevels()

  override fun setQuality(level: VideoQualityLevel) {
    if (!hlsActive) {
      super.setQuality(level)
      return
    }
    val numeric = level.numericId ?: level.id.toIntOrNull()
    when {
      level.id.equals("auto", ignoreCase = true) || numeric == -1 -> {
        currentHlsLevel = -1
        emit(VideoPlayerEvent.QualityChange, AUTO_VIDEO_QUALITY)
      }
      numeric != null && numeric in hlsLevels.indices -> {
        currentHlsLevel = numeric
        adaptiveSelectedLevel = hlsLevels[numeric]
        emit(VideoPlayerEvent.QualityChange, hlsLevels[numeric])
      }
      else -> setQualityById(level.label)
    }
  }

  override fun setQualityById(id: String) {
    if (!hlsActive) {
      super.setQualityById(id)
      return
    }
    if (id.equals("auto", ignoreCase = true) || id == "-1") {
      currentHlsLevel = -1
      emit(VideoPlayerEvent.QualityChange, AUTO_VIDEO_QUALITY)
      return
    }
    val numeric = id.toIntOrNull()
    if (numeric != null && numeric in hlsLevels.indices) {
      currentHlsLevel = numeric
      adaptiveSelectedLevel = hlsLevels[numeric]
      emit(VideoPlayerEvent.QualityChange, hlsLevels[numeric])
      return
    }
    val idx = hlsLevels.indexOfFirst { it.label.equals(id, ignoreCase = true) }
    if (idx >= 0) {
      currentHlsLevel = idx
      adaptiveSelectedLevel = hlsLevels[idx]
      emit(VideoPlayerEvent.QualityChange, hlsLevels[idx])
    }
  }

  override fun setQualityByIndex(index: Int) {
    if (!hlsActive) {
      super.setQualityByIndex(index)
      return
    }
    if (index < 0) {
      currentHlsLevel = -1
      emit(VideoPlayerEvent.QualityChange, AUTO_VIDEO_QUALITY)
    } else if (index in hlsLevels.indices) {
      currentHlsLevel = index
      adaptiveSelectedLevel = hlsLevels[index]
      emit(VideoPlayerEvent.QualityChange, hlsLevels[index])
    }
  }

  override fun getQuality(): VideoQualityLevel? {
    if (!hlsActive) return super.getQuality()
    if (currentHlsLevel < 0) return AUTO_VIDEO_QUALITY
    return hlsLevels.getOrNull(currentHlsLevel)
  }

  override fun destroy() {
    detachHls()
    super.destroy()
  }
}

/** HLS.js-compatible video provider (`@molecule/app-video-hls`). */
class HlsVideoProvider(
  val nativeHlsSupported: Boolean = false,
  val manifestLoader: ((String) -> String?)? = null,
) : VideoProvider {
  override fun getName(): String = "hls.js"

  override fun isLoaded(): Boolean = true

  override fun getSupportedFormats(): List<String> = listOf("video/mp4", "video/webm", "video/ogg", "application/x-mpegurl")

  override fun supportsHls(): Boolean = true

  override fun supportsDash(): Boolean = false

  override fun createPlayer(options: VideoOptions): HlsVideoPlayerInstance =
    HlsVideoPlayerInstance(options, nativeHlsSupported, manifestLoader)
}

/**
 * Interactive Compose video player chrome (`@molecule/app-video-player-{react,vue,svelte,solid,angular}`).
 * Supports play/pause, seek, mute, playback rate, quality selection, captions overlay, fullscreen, and PiP.
 */
@Composable
fun MoleculeVideoPlayer(
  player: VideoPlayerInstance,
  title: String? = null,
  poster: String? = null,
  captions: List<WebVttCue> = emptyList(),
  captionsLang: String = "en",
  captionsLabel: String = t("video.captions", "Captions"),
  autoPlay: Boolean = false,
  defaultMuted: Boolean = false,
  playbackRates: List<Double> = listOf(0.5, 1.0, 1.5, 2.0),
  onPlay: () -> Unit = {},
  onPause: () -> Unit = {},
  onEnded: () -> Unit = {},
  modifier: Modifier = Modifier,
  surface: (@Composable (VideoPlayerState) -> Unit)? = null,
) {
  var revision by remember(player) { mutableIntStateOf(0) }
  var captionsEnabled by remember(player) { mutableStateOf(true) }
  var qualityMenuOpen by remember(player) { mutableStateOf(false) }
  var rateMenuOpen by remember(player) { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  val latestPlay by rememberUpdatedState(onPlay)
  val latestPause by rememberUpdatedState(onPause)
  val latestEnded by rememberUpdatedState(onEnded)

  DisposableEffect(player) {
    val unsubs =
      VideoPlayerEvent.entries.map { event ->
        player.on(event) {
          revision++
          when (event) {
            VideoPlayerEvent.Play -> latestPlay()
            VideoPlayerEvent.Pause -> latestPause()
            VideoPlayerEvent.Ended -> latestEnded()
            else -> Unit
          }
        }
      }
    onDispose {
      unsubs.forEach { it() }
    }
  }

  LaunchedEffect(player, autoPlay, defaultMuted) {
    if (defaultMuted || autoPlay) {
      player.mute()
    }
    if (autoPlay) {
      player.play()
    }
  }

  // Read revision so state snapshots recompose on every player event.
  val state = remember(player, revision) { player.getState() }
  val qualityLevels = remember(player, revision) { player.getQualityLevels() }
  val gap = LocalTokens.current.gap
  val playLabel = t("video.play", "Play")
  val pauseLabel = t("video.pause", "Pause")
  val muteLabel = t("video.mute", "Mute")
  val unmuteLabel = t("video.unmute", "Unmute")
  val seekLabel = t("video.seek", "Seek")
  val fullscreenLabel = t("video.fullscreen", "Fullscreen")
  val pipLabel = t("video.pip", "Picture-in-Picture")
  val captionDesc = if (captionsLang.isBlank()) captionsLabel else "$captionsLabel ($captionsLang)"

  MoleculeCard {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      if (title != null) {
        Text(title, style = MaterialTheme.typography.titleMedium)
      }
      Box(Modifier.fillMaxWidth().padding(vertical = gap / 4)) {
        if (surface != null) {
          surface(state)
        } else {
          val sourceLabel = player.getSource()?.src ?: poster.orEmpty()
          Text(
            if (state.playing) "Playing: $sourceLabel" else poster ?: sourceLabel,
            style = MaterialTheme.typography.bodySmall,
          )
        }
      }

      if (captionsEnabled && captions.isNotEmpty()) {
        val activeCue = activeWebVttText(captions, state.currentTime)
        if (activeCue.isNotEmpty()) {
          Text(
            text = activeCue,
            style = MaterialTheme.typography.bodyMedium,
            modifier =
              Modifier.fillMaxWidth().semantics {
                contentDescription = captionDesc
                liveRegion = LiveRegionMode.Polite
              },
          )
        }
      }

      val maxDuration = state.duration.coerceAtLeast(0.0)
      Slider(
        value = state.currentTime.toFloat().coerceIn(0f, maxDuration.toFloat().coerceAtLeast(0.001f)),
        onValueChange = { player.seek(it.toDouble()) },
        valueRange = 0f..maxDuration.toFloat().coerceAtLeast(0.001f),
        enabled = maxDuration > 0.0,
        modifier = Modifier.fillMaxWidth().semantics { contentDescription = seekLabel },
      )

      Text(
        text = "${formatTime(state.currentTime)} / ${formatTime(state.duration)}",
        style = MaterialTheme.typography.labelMedium,
      )

      Row(
        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(gap / 2),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        TextButton(onClick = { player.togglePlay() }) {
          Text(if (state.playing) pauseLabel else playLabel)
        }
        TextButton(onClick = { player.toggleMute() }) {
          Text(if (state.muted) unmuteLabel else muteLabel)
        }
        Box {
          TextButton(onClick = { rateMenuOpen = true }) {
            Text("${state.playbackRate}x")
          }
          DropdownMenu(expanded = rateMenuOpen, onDismissRequest = { rateMenuOpen = false }) {
            playbackRates.forEach { rateOption ->
              DropdownMenuItem(
                text = { Text("${rateOption}x") },
                onClick = {
                  rateMenuOpen = false
                  player.setPlaybackRate(rateOption)
                },
              )
            }
          }
        }
        if (qualityLevels.isNotEmpty()) {
          Box {
            TextButton(onClick = { qualityMenuOpen = true }) {
              Text(state.quality?.label ?: qualityLevels.first().label)
            }
            DropdownMenu(expanded = qualityMenuOpen, onDismissRequest = { qualityMenuOpen = false }) {
              qualityLevels.forEach { level ->
                DropdownMenuItem(
                  text = { Text(level.label) },
                  onClick = {
                    qualityMenuOpen = false
                    player.setQuality(level)
                  },
                )
              }
            }
          }
        }
        if (captions.isNotEmpty() || player.getTextTracks().isNotEmpty()) {
          TextButton(
            onClick = { captionsEnabled = !captionsEnabled },
            modifier = Modifier.semantics { selected = captionsEnabled },
          ) {
            Text(captionsLabel)
          }
        }
        TextButton(
          onClick = { scope.launch { player.toggleFullscreen() } },
          modifier = Modifier.semantics { selected = state.fullscreen },
        ) {
          Text(fullscreenLabel)
        }
        TextButton(
          onClick = { scope.launch { player.togglePip() } },
          modifier = Modifier.semantics { selected = state.pip },
        ) {
          Text(pipLabel)
        }
      }

      val err = state.errorMessage
      if (err != null) {
        Text(err, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
      }
    }
  }
}
