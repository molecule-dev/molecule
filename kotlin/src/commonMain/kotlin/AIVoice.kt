package dev.molecule

import kotlin.math.floor
import kotlin.math.min
import kotlin.math.sqrt

data class VoiceTranscriptEvent(
  val transcript: String,
  val isFinal: Boolean,
  val confidence: Double,
)

data class VoiceErrorEvent(
  val code: String,
  val message: String,
)

enum class VoiceState { Idle, Listening, Processing, Speaking, Error }

data class VoiceRecognitionOptions(
  val language: String? = null,
  val continuous: Boolean = false,
  val interimResults: Boolean = true,
  val maxAlternatives: Int = 1,
)

data class VoiceSynthesisOptions(
  val language: String? = null,
  val voice: String? = null,
  val rate: Double = 1.0,
  val pitch: Double = 1.0,
  val volume: Double = 1.0,
)

data class VoiceDescriptor(
  val id: String,
  val name: String,
  val language: String,
  val isDefault: Boolean = false,
  val isLocal: Boolean = true,
)

data class VoiceEventHandlers(
  val onTranscript: ((VoiceTranscriptEvent) -> Unit)? = null,
  val onStateChange: ((VoiceState) -> Unit)? = null,
  val onError: ((VoiceErrorEvent) -> Unit)? = null,
  val onSpeakEnd: (() -> Unit)? = null,
)

data class AIVoiceConfig(
  val recognition: VoiceRecognitionOptions? = null,
  val synthesis: VoiceSynthesisOptions? = null,
)

interface AIVoiceProvider {
  val name: String

  fun startListening(
    options: VoiceRecognitionOptions? = null,
    handlers: VoiceEventHandlers? = null,
  )

  fun stopListening()

  suspend fun speak(
    text: String,
    options: VoiceSynthesisOptions? = null,
  )

  fun stopSpeaking()

  fun getState(): VoiceState

  fun isSupported(): Boolean = isRecognitionSupported() || isSynthesisSupported()

  fun isRecognitionSupported(): Boolean

  fun isSynthesisSupported(): Boolean

  suspend fun getAvailableVoices(): List<VoiceDescriptor>

  fun dispose()
}

val aiVoiceKey = Key<AIVoiceProvider>("ai-voice")

enum class VoiceEngineKind { Native, OnDevice }

data class VoiceEngineDef(
  val id: String,
  val label: String,
  val kind: VoiceEngineKind,
  val downloadMb: IntRange? = null,
  val accuracy: Int,
  val languages: Set<String>?,
  val create: () -> AIVoiceProvider,
) {
  init {
    require(accuracy in 1..3)
  }
}

class VoiceEngineCatalog(
  private val registry: Registry,
) {
  private var engines: List<VoiceEngineDef> = emptyList()
  private var selectedId: String? = null

  fun registerVoiceEngines(defs: List<VoiceEngineDef>) {
    engines = defs.toList()
  }

  fun listVoiceEngines(): List<VoiceEngineDef> = engines

  fun selectVoiceEngine(id: String): VoiceEngineDef? {
    val def = engines.firstOrNull { it.id == id } ?: return null
    selectedId = id
    registry.bond(aiVoiceKey, def.create())
    return def
  }

  fun getSelectedVoiceEngineId(): String? = selectedId

  fun coversLanguage(
    def: VoiceEngineDef,
    language: String,
  ): Boolean {
    val covered = def.languages ?: return true
    return language.substringBefore('-').lowercase() in covered
  }
}

interface SpeechRecognitionSession {
  fun start()

  fun abort()
}

interface SpeechRecognitionDriver {
  fun createSession(
    options: VoiceRecognitionOptions,
    onStart: () -> Unit,
    onResult: (transcript: String, isFinal: Boolean, confidence: Double) -> Unit,
    onError: (code: String, message: String) -> Unit,
    onEnd: () -> Unit,
  ): SpeechRecognitionSession
}

interface SpeechSynthesisDriver {
  suspend fun speak(
    text: String,
    options: VoiceSynthesisOptions,
    onEnd: () -> Unit,
    onError: (code: String) -> Unit,
  )

  fun cancel()

  suspend fun voices(): List<VoiceDescriptor>
}

class DefaultVoiceProvider(
  private val recognitionDriver: SpeechRecognitionDriver? = null,
  private val synthesisDriver: SpeechSynthesisDriver? = null,
  private val config: AIVoiceConfig = AIVoiceConfig(),
  private val autoRestart: Boolean = true,
) : AIVoiceProvider {
  override val name: String = "default"
  private var state: VoiceState = VoiceState.Idle
  private var session: SpeechRecognitionSession? = null
  private var handlers: VoiceEventHandlers = VoiceEventHandlers()
  private var disposed = false
  private var shouldRestart = false

  override fun startListening(
    options: VoiceRecognitionOptions?,
    handlers: VoiceEventHandlers?,
  ) {
    if (disposed) return
    val driver = recognitionDriver
    if (driver == null) {
      handlers?.onError?.invoke(VoiceErrorEvent("not-supported", "Speech recognition is not supported"))
      return
    }
    stopListening()
    this.handlers = handlers ?: VoiceEventHandlers()
    val merged =
      VoiceRecognitionOptions(
        language = options?.language ?: config.recognition?.language ?: "en-US",
        continuous = options?.continuous ?: config.recognition?.continuous ?: false,
        interimResults = options?.interimResults ?: config.recognition?.interimResults ?: true,
        maxAlternatives = options?.maxAlternatives ?: config.recognition?.maxAlternatives ?: 1,
      )
    shouldRestart = autoRestart && merged.continuous
    lateinit var created: SpeechRecognitionSession
    created =
      driver.createSession(
        options = merged,
        onStart = { setState(VoiceState.Listening) },
        onResult = { text, isFinal, conf ->
          this.handlers.onTranscript?.invoke(VoiceTranscriptEvent(text, isFinal, conf))
        },
        onError = { code, message ->
          if (code == "aborted") return@createSession
          if (code == "no-speech" && shouldRestart) return@createSession
          setState(VoiceState.Error)
          this.handlers.onError?.invoke(VoiceErrorEvent(code, message.ifBlank { "Speech recognition error: $code" }))
        },
        onEnd = {
          if (shouldRestart && !disposed && state == VoiceState.Listening) {
            runCatching { created.start() }.onFailure { setState(VoiceState.Idle) }
          } else if (state != VoiceState.Error) {
            setState(VoiceState.Idle)
          }
        },
      )
    session = created
    runCatching { created.start() }.onFailure { err ->
      this.handlers.onError?.invoke(VoiceErrorEvent("start-failed", err.message ?: "Failed to start"))
    }
  }

  override fun stopListening() {
    shouldRestart = false
    session?.let { runCatching { it.abort() } }
    session = null
    if (state == VoiceState.Listening) setState(VoiceState.Idle)
  }

  override suspend fun speak(
    text: String,
    options: VoiceSynthesisOptions?,
  ) {
    if (disposed) return
    val synth = synthesisDriver ?: throw IllegalStateException("Speech synthesis is not supported")
    synth.cancel()
    val merged =
      VoiceSynthesisOptions(
        language = options?.language ?: config.synthesis?.language ?: "en-US",
        voice = options?.voice ?: config.synthesis?.voice,
        rate = options?.rate ?: config.synthesis?.rate ?: 1.0,
        pitch = options?.pitch ?: config.synthesis?.pitch ?: 1.0,
        volume = options?.volume ?: config.synthesis?.volume ?: 1.0,
      )
    setState(VoiceState.Speaking)
    var failure: String? = null
    synth.speak(
      text = text,
      options = merged,
      onEnd = {
        if (state == VoiceState.Speaking) setState(VoiceState.Idle)
        handlers.onSpeakEnd?.invoke()
      },
      onError = { code ->
        if (code == "canceled" || code == "interrupted") {
          if (state == VoiceState.Speaking) setState(VoiceState.Idle)
        } else {
          setState(VoiceState.Error)
          handlers.onError?.invoke(VoiceErrorEvent(code, "Speech synthesis error: $code"))
          failure = code
        }
      },
    )
    failure?.let { throw IllegalStateException("Speech synthesis error: $it") }
  }

  override fun stopSpeaking() {
    synthesisDriver?.cancel()
    if (state == VoiceState.Speaking) setState(VoiceState.Idle)
  }

  override fun getState(): VoiceState = state

  override fun isRecognitionSupported(): Boolean = recognitionDriver != null

  override fun isSynthesisSupported(): Boolean = synthesisDriver != null

  override suspend fun getAvailableVoices(): List<VoiceDescriptor> = synthesisDriver?.voices().orEmpty()

  override fun dispose() {
    disposed = true
    stopListening()
    stopSpeaking()
    handlers = VoiceEventHandlers()
  }

  private fun setState(next: VoiceState) {
    if (state != next) {
      state = next
      handlers.onStateChange?.invoke(next)
    }
  }
}

enum class ModelLoadStage { Downloading, Loading, Ready, Error }

data class ModelProgressEvent(
  val status: ModelLoadStage,
  val progress: Int? = null,
  val file: String? = null,
)

class EnergyVadSegmenter(
  private val speechThreshold: Double = 0.01,
  private val silenceMs: Int = 800,
  private val maxChunkSeconds: Double = 15.0,
  private val minSpeechSeconds: Double = 0.35,
) {
  private val speechFrames = mutableListOf<FloatArray>()
  private var inSpeech = false
  private var silentSamples = 0
  private var speechSamples = 0

  fun pushFrame(
    frame: FloatArray,
    sampleRate: Int,
  ): FloatArray? {
    if (frame.isEmpty()) return null
    var sumSquares = 0.0
    for (sample in frame) sumSquares += sample * sample
    val rms = sqrt(sumSquares / frame.size)
    if (rms >= speechThreshold) {
      inSpeech = true
      silentSamples = 0
    } else if (inSpeech) {
      silentSamples += frame.size
    }
    if (!inSpeech) return null
    speechFrames.add(frame.copyOf())
    speechSamples += frame.size
    val silenceReached = silentSamples >= (silenceMs / 1000.0) * sampleRate
    val capReached = speechSamples >= maxChunkSeconds * sampleRate
    return if (silenceReached || capReached) flush(sampleRate) else null
  }

  fun flush(sampleRate: Int): FloatArray? {
    val frames = speechFrames.toList()
    val total = speechSamples
    reset()
    if (total < minSpeechSeconds * sampleRate) return null
    val out = FloatArray(total)
    var offset = 0
    for (frame in frames) {
      frame.copyInto(out, offset)
      offset += frame.size
    }
    return out
  }

  fun reset() {
    speechFrames.clear()
    inSpeech = false
    silentSamples = 0
    speechSamples = 0
  }
}

fun resampleTo16k(
  pcm: FloatArray,
  fromRate: Int,
): FloatArray {
  val targetRate = 16000
  if (fromRate == targetRate || pcm.isEmpty()) return pcm
  val ratio = fromRate.toDouble() / targetRate.toDouble()
  val outLength = floor(pcm.size / ratio).toInt()
  val out = FloatArray(outLength)
  for (i in 0 until outLength) {
    val position = i * ratio
    val index = floor(position).toInt()
    val frac = (position - index).toFloat()
    val a = pcm.getOrElse(index) { 0f }
    val b = pcm.getOrElse(index + 1) { a }
    out[i] = a + (b - a) * frac
  }
  return out
}

val PARAKEET_V3_LANGUAGES: Set<String> =
  setOf("en", "fr", "de", "es", "it", "pt", "nl", "pl", "ru", "uk", "ja", "ko", "zh")

val WHISTLE_LANGUAGES: Set<String> = setOf("en", "de", "fr", "es", "it", "nl", "pl")

fun parakeetSupportsLanguage(
  language: String,
  model: String = "parakeet-tdt-0.6b-v3",
): Boolean {
  val base = language.substringBefore('-').lowercase()
  return if (model.contains("v2")) base == "en" else base in PARAKEET_V3_LANGUAGES
}

fun whisperPrimaryLanguage(language: String): String = language.substringBefore('-').lowercase()

fun whistleSupportsLanguage(language: String): Boolean = language.substringBefore('-').lowercase() in WHISTLE_LANGUAGES

fun normalizeWhistleKeywords(keywords: List<String>?): String? {
  if (keywords.isNullOrEmpty()) return null
  val joined = keywords.joinToString("\n")
  return joined.takeIf { it.isNotEmpty() }
}

data class TranscribedWord(
  val word: String,
  val start: Double,
  val end: Double,
  val probability: Double,
)

data class OnDeviceTranscript(
  val text: String,
  val confidence: Double? = null,
  val words: List<TranscribedWord> = emptyList(),
)

enum class OnDeviceBackend { Auto, WebGpu, Wasm }

fun interface OnDeviceTranscriber {
  suspend fun transcribe(
    pcm16k: FloatArray,
    language: String?,
    keywords: String?,
  ): OnDeviceTranscript
}

abstract class OnDeviceVoiceProvider(
  override val name: String,
  private val transcriber: OnDeviceTranscriber?,
  private val synthesisDriver: SpeechSynthesisDriver?,
  private val speechThreshold: Double,
  private val silenceMs: Int,
  private val maxChunkSeconds: Double,
  private val onModelProgress: ((ModelProgressEvent) -> Unit)? = null,
) : AIVoiceProvider {
  private val vad = EnergyVadSegmenter(speechThreshold, silenceMs, maxChunkSeconds)
  private val queue = ArrayDeque<FloatArray>()
  private var state: VoiceState = VoiceState.Idle
  private var handlers: VoiceEventHandlers = VoiceEventHandlers()
  private var listening = false
  private var disposed = false
  private var sessionId = 0
  private var lastSampleRate = 16000
  protected var activeLanguage: String? = null
  protected var activeKeywords: String? = null

  protected open fun validateLanguage(language: String?): VoiceErrorEvent? = null

  protected open fun resolveTranscriptionLanguage(language: String?): String? = language

  override fun startListening(
    options: VoiceRecognitionOptions?,
    handlers: VoiceEventHandlers?,
  ) {
    if (disposed || listening) return
    this.handlers = handlers ?: VoiceEventHandlers()
    val langError = validateLanguage(options?.language)
    if (langError != null) {
      this.handlers.onError?.invoke(langError)
      return
    }
    if (transcriber == null) {
      this.handlers.onError?.invoke(VoiceErrorEvent("not-supported", "On-device transcription not supported"))
      return
    }
    activeLanguage = resolveTranscriptionLanguage(options?.language)
    listening = true
    sessionId++
    onModelProgress?.invoke(ModelProgressEvent(ModelLoadStage.Ready))
    setState(VoiceState.Listening)
  }

  suspend fun feedAudioFrame(
    frame: FloatArray,
    sampleRate: Int = 16000,
  ) {
    if (!listening || disposed) return
    lastSampleRate = sampleRate
    val chunk = vad.pushFrame(frame, sampleRate) ?: return
    enqueueChunk(chunk, sampleRate)
    drainQueue()
  }

  suspend fun finishListeningAndDrain() {
    if (!listening) return
    listening = false
    sessionId++
    vad.flush(lastSampleRate)?.let { enqueueChunk(it, lastSampleRate) }
    vad.reset()
    if (queue.isNotEmpty()) {
      setState(VoiceState.Processing)
      drainQueue()
    } else {
      setState(VoiceState.Idle)
    }
  }

  override fun stopListening() {
    if (!listening) return
    listening = false
    sessionId++
    vad.flush(lastSampleRate)?.let { enqueueChunk(it, lastSampleRate) }
    vad.reset()
    setState(if (queue.isNotEmpty()) VoiceState.Processing else VoiceState.Idle)
  }

  private fun enqueueChunk(
    chunk: FloatArray,
    sampleRate: Int,
  ) {
    queue.addLast(resampleTo16k(chunk, sampleRate))
  }

  suspend fun drainQueue() {
    val engine = transcriber ?: return
    while (queue.isNotEmpty() && !disposed) {
      val chunk = queue.removeFirst()
      try {
        val result = engine.transcribe(chunk, activeLanguage, activeKeywords)
        val text = result.text.trim()
        if (text.isNotEmpty()) {
          val avgProb =
            result.words
              .takeIf { it.isNotEmpty() }
              ?.map { it.probability }
              ?.average()
          handlers.onTranscript?.invoke(
            VoiceTranscriptEvent(
              transcript = text,
              isFinal = true,
              confidence = result.confidence ?: avgProb ?: 1.0,
            ),
          )
        }
        if (listening && state == VoiceState.Error) setState(VoiceState.Listening)
      } catch (err: Exception) {
        if (disposed) return
        setState(VoiceState.Error)
        handlers.onError?.invoke(VoiceErrorEvent("transcription-failed", err.message ?: "Transcription failed"))
      }
    }
    if (state == VoiceState.Processing && !listening) setState(VoiceState.Idle)
  }

  override suspend fun speak(
    text: String,
    options: VoiceSynthesisOptions?,
  ) {
    if (disposed) return
    val synth = synthesisDriver ?: throw IllegalStateException("Speech synthesis is not supported")
    synth.cancel()
    setState(VoiceState.Speaking)
    var failure: String? = null
    synth.speak(
      text = text,
      options = options ?: VoiceSynthesisOptions(),
      onEnd = {
        if (state == VoiceState.Speaking) setState(VoiceState.Idle)
        handlers.onSpeakEnd?.invoke()
      },
      onError = { code ->
        if (code == "canceled" || code == "interrupted") {
          if (state == VoiceState.Speaking) setState(VoiceState.Idle)
        } else {
          setState(VoiceState.Error)
          failure = code
        }
      },
    )
    failure?.let { throw IllegalStateException("Speech synthesis error: $it") }
  }

  override fun stopSpeaking() {
    synthesisDriver?.cancel()
    if (state == VoiceState.Speaking) setState(VoiceState.Idle)
  }

  override fun getState(): VoiceState = state

  override fun isRecognitionSupported(): Boolean = transcriber != null

  override fun isSynthesisSupported(): Boolean = synthesisDriver != null

  override suspend fun getAvailableVoices(): List<VoiceDescriptor> = synthesisDriver?.voices().orEmpty()

  override fun dispose() {
    disposed = true
    listening = false
    sessionId++
    vad.reset()
    queue.clear()
    stopSpeaking()
    setState(VoiceState.Idle)
    handlers = VoiceEventHandlers()
  }

  private fun setState(next: VoiceState) {
    if (state != next) {
      state = next
      handlers.onStateChange?.invoke(next)
    }
  }
}

class ParakeetVoiceProvider(
  transcriber: OnDeviceTranscriber?,
  synthesisDriver: SpeechSynthesisDriver? = null,
  val model: String = "parakeet-tdt-0.6b-v3",
  val backend: OnDeviceBackend = OnDeviceBackend.Auto,
  speechThreshold: Double = 0.01,
  silenceMs: Int = 800,
  maxChunkSeconds: Double = 15.0,
  onModelProgress: ((ModelProgressEvent) -> Unit)? = null,
) : OnDeviceVoiceProvider("parakeet", transcriber, synthesisDriver, speechThreshold, silenceMs, maxChunkSeconds, onModelProgress) {
  override fun resolveTranscriptionLanguage(language: String?): String? = null
}

class WhisperVoiceProvider(
  transcriber: OnDeviceTranscriber?,
  synthesisDriver: SpeechSynthesisDriver? = null,
  val model: String = "onnx-community/whisper-base",
  val backend: OnDeviceBackend = OnDeviceBackend.Auto,
  speechThreshold: Double = 0.01,
  silenceMs: Int = 800,
  maxChunkSeconds: Double = 12.0,
  onModelProgress: ((ModelProgressEvent) -> Unit)? = null,
) : OnDeviceVoiceProvider(
    name = "whisper",
    transcriber = transcriber,
    synthesisDriver = synthesisDriver,
    speechThreshold = speechThreshold,
    silenceMs = silenceMs,
    maxChunkSeconds = min(maxChunkSeconds, 30.0),
    onModelProgress = onModelProgress,
  ) {
  override fun resolveTranscriptionLanguage(language: String?): String? {
    if (language.isNullOrBlank()) return null
    val isMultilingualWhisper = model.contains("whisper", ignoreCase = true) && !model.contains(".en", ignoreCase = true)
    return if (isMultilingualWhisper) whisperPrimaryLanguage(language) else null
  }
}

class WhistleVoiceProvider(
  transcriber: OnDeviceTranscriber?,
  synthesisDriver: SpeechSynthesisDriver? = null,
  val forcedLanguage: String? = null,
  keywords: List<String>? = null,
  val wordTimestamps: Boolean = false,
  speechThreshold: Double = 0.01,
  silenceMs: Int = 800,
  maxChunkSeconds: Double = 15.0,
  onModelProgress: ((ModelProgressEvent) -> Unit)? = null,
) : OnDeviceVoiceProvider(
    name = "whistle",
    transcriber = transcriber,
    synthesisDriver = synthesisDriver,
    speechThreshold = speechThreshold,
    silenceMs = silenceMs,
    maxChunkSeconds = min(maxChunkSeconds, 30.0),
    onModelProgress = onModelProgress,
  ) {
  init {
    activeKeywords = normalizeWhistleKeywords(keywords)
  }

  override fun validateLanguage(language: String?): VoiceErrorEvent? {
    if (language.isNullOrBlank()) return null
    val base = language.substringBefore('-').lowercase()
    if (!whistleSupportsLanguage(base)) {
      return VoiceErrorEvent(
        "language-not-supported",
        "Whistle transcribes ${WHISTLE_LANGUAGES.joinToString(", ")} — not '$base'",
      )
    }
    return null
  }

  override fun resolveTranscriptionLanguage(language: String?): String? = language?.substringBefore('-')?.lowercase() ?: forcedLanguage
}
