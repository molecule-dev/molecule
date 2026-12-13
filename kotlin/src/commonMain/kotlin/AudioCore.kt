package dev.molecule

data class AudioPlayerOptions(
  val src: List<String>,
  val autoplay: Boolean = false,
  val loop: Boolean = false,
  val volume: Float = 1f,
  val onEnd: (() -> Unit)? = null,
  val onProgress: ((currentTimeSeconds: Double, durationSeconds: Double) -> Unit)? = null,
) {
  constructor(
    src: String,
    autoplay: Boolean = false,
    loop: Boolean = false,
    volume: Float = 1f,
    onEnd: (() -> Unit)? = null,
    onProgress: ((currentTimeSeconds: Double, durationSeconds: Double) -> Unit)? = null,
  ) : this(listOf(src), autoplay, loop, volume, onEnd, onProgress)
}

interface AudioPlayerInstance {
  fun play()

  fun pause()

  fun stop()

  fun seek(timeSeconds: Double)

  fun setVolume(volume: Float)

  fun getVolume(): Float

  fun getCurrentTime(): Double

  fun getDuration(): Double

  fun isPlaying(): Boolean

  fun destroy()
}

interface AudioCoreProvider {
  val name: String

  fun createPlayer(options: AudioPlayerOptions): AudioPlayerInstance
}

class InMemoryAudioPlayerInstance(
  val options: AudioPlayerOptions,
  private val simulatedDurationSeconds: Double = 60.0,
) : AudioPlayerInstance {
  private var playing = false
  private var positionSeconds = 0.0
  private var volume = options.volume.coerceIn(0f, 1f)
  private var destroyed = false

  init {
    require(options.src.any { it.isNotBlank() }) { "AudioPlayerOptions.src must contain at least one non-blank source" }
    if (options.autoplay) {
      play()
    }
  }

  override fun play() {
    if (destroyed) return
    playing = true
  }

  override fun pause() {
    if (destroyed) return
    playing = false
  }

  override fun stop() {
    if (destroyed) return
    playing = false
    positionSeconds = 0.0
  }

  override fun seek(timeSeconds: Double) {
    if (destroyed) return
    val safe = if (timeSeconds.isFinite()) timeSeconds else 0.0
    positionSeconds = safe.coerceIn(0.0, simulatedDurationSeconds)
    options.onProgress?.invoke(positionSeconds, simulatedDurationSeconds)
  }

  override fun setVolume(volume: Float) {
    if (destroyed) return
    this.volume = if (volume.isFinite()) volume.coerceIn(0f, 1f) else 0f
  }

  override fun getVolume(): Float = if (destroyed) 0f else volume

  override fun getCurrentTime(): Double = if (destroyed) 0.0 else positionSeconds

  override fun getDuration(): Double = if (destroyed) 0.0 else simulatedDurationSeconds

  override fun isPlaying(): Boolean = !destroyed && playing

  fun advanceTime(deltaSeconds: Double) {
    if (destroyed || !playing || !deltaSeconds.isFinite() || deltaSeconds <= 0.0) return
    val next = positionSeconds + deltaSeconds
    if (next >= simulatedDurationSeconds) {
      if (options.loop) {
        positionSeconds = next % simulatedDurationSeconds
        options.onProgress?.invoke(positionSeconds, simulatedDurationSeconds)
      } else {
        positionSeconds = simulatedDurationSeconds
        playing = false
        options.onProgress?.invoke(positionSeconds, simulatedDurationSeconds)
        options.onEnd?.invoke()
      }
    } else {
      positionSeconds = next
      options.onProgress?.invoke(positionSeconds, simulatedDurationSeconds)
    }
  }

  override fun destroy() {
    if (destroyed) return
    destroyed = true
    playing = false
    positionSeconds = 0.0
  }
}

class InMemoryAudioCoreProvider(
  override val name: String = "memory",
  private val defaultDurationSeconds: Double = 60.0,
) : AudioCoreProvider {
  val createdPlayers = mutableListOf<InMemoryAudioPlayerInstance>()

  override fun createPlayer(options: AudioPlayerOptions): AudioPlayerInstance {
    val player = InMemoryAudioPlayerInstance(options, defaultDurationSeconds)
    createdPlayers += player
    return player
  }
}

val audioCoreKey = Key<AudioCoreProvider>("audio")

fun Registry.setAudioProvider(provider: AudioCoreProvider) = bond(audioCoreKey, provider)

fun Registry.getAudioProvider(): AudioCoreProvider? = get(audioCoreKey)

fun Registry.hasAudioProvider(): Boolean = isBonded(audioCoreKey)

fun Registry.requireAudioProvider(): AudioCoreProvider =
  get(audioCoreKey) ?: error("Audio provider not configured. Bond an audio provider first.")
