package dev.molecule

import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AISuiteTest {
  @Test
  fun assistantStreamsSseUpdatesContextTrimsMessagesAndLoadsHistory() =
    runTest {
      val bodies = mutableListOf<JsonObject>()
      var deleted = false
      val adapter =
        object : StreamingHttpAdapter {
          override suspend fun postStream(
            url: String,
            headers: Map<String, String>,
            body: JsonObject,
          ): StreamHttpResponse {
            bodies.add(body)
            return StreamHttpResponse(
              status = 200,
              chunks =
                flowOf(
                  "data: {\"type\":\"thinking\",\"content\":\"step\"}\n",
                  "data: {\"type\":\"text\",\"content\":\"Hello \"}\ndata: invalid-json\n",
                  "data: {\"type\":\"text\",\"content\":\"world\"}\n",
                  "data: {\"type\":\"suggestion\",\"suggestions\":[{\"id\":\"s1\",\"label\":\"Next\",\"action\":\"next\"}]}\n",
                  "data: {\"type\":\"done\",\"usage\":{\"inputTokens\":10,\"outputTokens\":5}}",
                ),
            )
          }

          override suspend fun getText(
            url: String,
            headers: Map<String, String>,
          ): StreamHttpResponse =
            StreamHttpResponse(
              status = 200,
              contentType = "application/json",
              bodyText = """{"messages":[{"id":"h1","role":"user","content":"prev","timestamp":42}]}""",
            )

          override suspend fun delete(
            url: String,
            headers: Map<String, String>,
          ): StreamHttpResponse {
            deleted = true
            return StreamHttpResponse(204)
          }
        }

      val provider = DefaultAssistantProvider(adapter, baseUrl = "https://api.example", nowMs = { 100L })
      val snapshots = mutableListOf<AssistantPanelState>()
      val unsubscribe = provider.subscribe { snapshots.add(it) }
      val config =
        AIAssistantConfig(
          endpoint = "/assistant",
          position = AssistantPanelPosition.Left,
          systemContext = "sys",
          maxMessages = 2,
        )

      provider.toggle(config)
      assertTrue(provider.getState().isOpen)
      assertEquals(AssistantPanelPosition.Left, provider.getState().position)
      provider.setContext(listOf(AssistantContext("file", "App.kt", "fun main() {}")))

      val events = mutableListOf<AssistantStreamEvent>()
      provider.sendMessage("Hi", config) { events.add(it) }

      assertEquals(
        "Hello world",
        provider
          .getState()
          .messages
          .last()
          .content,
      )
      assertFalse(provider.getState().isLoading)
      assertEquals(1, provider.getState().suggestions.size)
      assertEquals("sys", bodies.single()["systemContext"]?.jsonPrimitive?.content)
      assertTrue(events.any { it is AssistantStreamEvent.Done && it.usage?.outputTokens == 5 })

      val history = provider.loadHistory(config)
      assertEquals(1, history.size)
      assertEquals("h1", history.single().id)

      provider.clearContext()
      assertTrue(provider.getState().context.isEmpty())
      provider.clearHistory(config)
      assertTrue(deleted)
      assertTrue(provider.getState().messages.isEmpty())
      provider.close()
      assertFalse(provider.getState().isOpen)
      unsubscribe()
      assertTrue(snapshots.isNotEmpty())
    }

  @Test
  fun copilotStreamsSuggestionsHandlesErrorsAndPostsFeedback() =
    runTest {
      val postedUrls = mutableListOf<String>()
      val adapter =
        object : StreamingHttpAdapter {
          override suspend fun postStream(
            url: String,
            headers: Map<String, String>,
            body: JsonObject,
          ): StreamHttpResponse {
            postedUrls.add(url)
            if (url.endsWith("/feedback")) return StreamHttpResponse(200, "application/json", bodyText = "{}")
            return StreamHttpResponse(
              status = 200,
              chunks =
                flowOf(
                  "data: {\"type\":\"suggestion\",\"suggestion\":{\"id\":\"c1\",\"text\":\"return 42\",\"range\":{\"startLine\":1,\"startColumn\":0,\"endLine\":1,\"endColumn\":0}}}\n",
                  "data: {\"type\":\"done\"}\n",
                ),
            )
          }

          override suspend fun getText(
            url: String,
            headers: Map<String, String>,
          ): StreamHttpResponse = StreamHttpResponse(404)

          override suspend fun delete(
            url: String,
            headers: Map<String, String>,
          ): StreamHttpResponse = StreamHttpResponse(404)
        }

      val provider = DefaultCopilotProvider(adapter, baseUrl = "https://api.example")
      val config = AICopilotConfig(endpoint = "/copilot", maxSuggestions = 3, model = "fast")
      val events = mutableListOf<CopilotEvent>()
      provider.getSuggestions(CopilotContext("fun f() { ", " }", language = "kotlin"), config) { events.add(it) }

      val single = events.filterIsInstance<CopilotEvent.Single>().single().suggestion
      assertEquals("c1", single.id)
      assertEquals(1, single.range?.startLine)
      assertTrue(events.last() is CopilotEvent.Done)

      provider.acceptSuggestion(single, config)
      provider.rejectSuggestion(single, config)
      assertEquals(3, postedUrls.size)
      assertEquals("https://api.example/copilot/feedback", postedUrls[1])
      assertEquals("https://api.example/copilot/feedback", postedUrls[2])
    }

  @Test
  fun imageGeneratorSupportsJsonAndSseModesHistoryAndDelete() =
    runTest {
      var mode = "json"
      var deletedUrl = ""
      val adapter =
        object : StreamingHttpAdapter {
          override suspend fun postStream(
            url: String,
            headers: Map<String, String>,
            body: JsonObject,
          ): StreamHttpResponse =
            if (mode == "json") {
              StreamHttpResponse(
                status = 200,
                contentType = "application/json",
                bodyText = """{"images":[{"id":"i1","url":"https://img/1.png","prompt":"cat"}]}""",
              )
            } else {
              StreamHttpResponse(
                status = 200,
                contentType = "text/event-stream",
                chunks =
                  flowOf(
                    "data: {\"type\":\"started\"}\n",
                    "data: {\"type\":\"progress\",\"percent\":50}\n",
                    "data: {\"type\":\"image\",\"image\":{\"id\":\"i2\",\"url\":\"https://img/2.png\",\"prompt\":\"dog\",\"width\":512,\"height\":512}}\n",
                    "data: {\"type\":\"done\",\"images\":[{\"id\":\"i2\",\"url\":\"https://img/2.png\",\"prompt\":\"dog\",\"width\":512,\"height\":512}]}\n",
                  ),
              )
            }

          override suspend fun getText(
            url: String,
            headers: Map<String, String>,
          ): StreamHttpResponse =
            StreamHttpResponse(
              status = 200,
              contentType = "application/json",
              bodyText = """{"images":[{"id":"h1","url":"https://img/h1.png","prompt":"old"}]}""",
            )

          override suspend fun delete(
            url: String,
            headers: Map<String, String>,
          ): StreamHttpResponse {
            deletedUrl = url
            return StreamHttpResponse(204)
          }
        }

      val provider = HttpImageGeneratorProvider(adapter, baseUrl = "https://api.example", nowMs = { 77L })
      val config = ImageGenerationConfig(endpoint = "/images", model = "img-v1")
      val jsonEvents = mutableListOf<ImageGenerationEvent>()
      val jsonImages =
        provider.generate(
          ImageGenerationRequest(prompt = "cat", size = ImageSizePreset.Square512),
          config,
        ) { jsonEvents.add(it) }
      assertEquals(1, jsonImages.size)
      assertEquals(512, jsonImages.single().width)
      assertTrue(jsonEvents.first() is ImageGenerationEvent.Started)
      assertTrue(jsonEvents.last() is ImageGenerationEvent.Done)

      mode = "sse"
      val sseEvents = mutableListOf<ImageGenerationEvent>()
      val sseImages = provider.generate(ImageGenerationRequest(prompt = "dog"), config) { sseEvents.add(it) }
      assertEquals("i2", sseImages.single().id)
      assertTrue(sseEvents.any { it is ImageGenerationEvent.Progress && it.percent == 50 })

      assertEquals(1, provider.loadHistory(config).size)
      provider.deleteImage("img 1/a", config)
      assertEquals("https://api.example/images/img%201%2Fa", deletedUrl)
    }

  @Test
  fun voiceCatalogDefaultAndOnDeviceProvidersCoverVadResamplingAndLanguages() =
    runTest {
      val registry = Registry()
      val catalog = VoiceEngineCatalog(registry)
      var startedOptions: VoiceRecognitionOptions? = null
      var emitResult: ((String, Boolean, Double) -> Unit)? = null
      var emitError: ((String, String) -> Unit)? = null
      var emitStart: (() -> Unit)? = null
      val recDriver =
        object : SpeechRecognitionDriver {
          override fun createSession(
            options: VoiceRecognitionOptions,
            onStart: () -> Unit,
            onResult: (String, Boolean, Double) -> Unit,
            onError: (String, String) -> Unit,
            onEnd: () -> Unit,
          ): SpeechRecognitionSession {
            startedOptions = options
            emitStart = onStart
            emitResult = onResult
            emitError = onError
            return object : SpeechRecognitionSession {
              override fun start() {
                onStart()
              }

              override fun abort() = Unit
            }
          }
        }
      val synthDriver =
        object : SpeechSynthesisDriver {
          override suspend fun speak(
            text: String,
            options: VoiceSynthesisOptions,
            onEnd: () -> Unit,
            onError: (String) -> Unit,
          ) {
            if (text == "fail") onError("audio-busy") else onEnd()
          }

          override fun cancel() = Unit

          override suspend fun voices(): List<VoiceDescriptor> = listOf(VoiceDescriptor("v1", "English", "en-US", isDefault = true))
        }

      catalog.registerVoiceEngines(
        listOf(
          VoiceEngineDef("native", "Native", VoiceEngineKind.Native, null, 2, null) {
            DefaultVoiceProvider(recDriver, synthDriver)
          },
          VoiceEngineDef("whistle", "Whistle", VoiceEngineKind.OnDevice, 17..18, 3, WHISTLE_LANGUAGES) {
            WhistleVoiceProvider(
              transcriber = { pcm, lang, kw ->
                OnDeviceTranscript(
                  text = "heard:${pcm.size}:$lang:$kw",
                  words = listOf(TranscribedWord("heard", 0.0, 0.5, 0.8), TranscribedWord("ok", 0.5, 1.0, 0.9)),
                )
              },
              synthesisDriver = synthDriver,
              keywords = listOf("Molecule", "Compose"),
              wordTimestamps = true,
            )
          },
        ),
      )

      val nativeDef = catalog.selectVoiceEngine("native")!!
      assertEquals("native", catalog.getSelectedVoiceEngineId())
      assertTrue(catalog.coversLanguage(nativeDef, "ja-JP"))
      val defaultProvider = registry.getProvider(aiVoiceKey)
      assertTrue(defaultProvider.isSupported())
      assertEquals(1, defaultProvider.getAvailableVoices().size)

      val transcripts = mutableListOf<VoiceTranscriptEvent>()
      val errors = mutableListOf<VoiceErrorEvent>()
      defaultProvider.startListening(
        VoiceRecognitionOptions(language = "fr-FR", continuous = true),
        VoiceEventHandlers(
          onTranscript = { transcripts.add(it) },
          onError = { errors.add(it) },
        ),
      )
      assertEquals("fr-FR", startedOptions?.language)
      assertEquals(VoiceState.Listening, defaultProvider.getState())
      emitResult?.invoke("bonjour", true, 0.95)
      emitError?.invoke("aborted", "")
      emitError?.invoke("no-speech", "")
      assertEquals(VoiceState.Listening, defaultProvider.getState())
      assertTrue(errors.isEmpty())
      assertEquals("bonjour", transcripts.single().transcript)
      defaultProvider.speak("hello")
      assertEquals(VoiceState.Idle, defaultProvider.getState())
      assertFailsWith<IllegalStateException> { defaultProvider.speak("fail") }
      defaultProvider.dispose()
      assertNotNullEmitStart(emitStart)

      // On-device Parakeet, Whisper, and Whistle contracts
      assertTrue(parakeetSupportsLanguage("ja-JP"))
      assertFalse(parakeetSupportsLanguage("ja-JP", "parakeet-tdt-0.6b-v2"))
      assertEquals("es", whisperPrimaryLanguage("es-MX"))
      assertTrue(whistleSupportsLanguage("pl-PL"))
      assertFalse(whistleSupportsLanguage("ja-JP"))
      assertEquals("A\nB", normalizeWhistleKeywords(listOf("A", "B")))
      assertNull(normalizeWhistleKeywords(emptyList()))

      val resampled = resampleTo16k(FloatArray(32000) { 0.5f }, 32000)
      assertEquals(16000, resampled.size)

      val whistleErrors = mutableListOf<VoiceErrorEvent>()
      val whistleTranscripts = mutableListOf<VoiceTranscriptEvent>()
      val whistle = catalog.selectVoiceEngine("whistle")!!.create() as WhistleVoiceProvider
      whistle.startListening(VoiceRecognitionOptions(language = "ja-JP"), VoiceEventHandlers(onError = { whistleErrors.add(it) }))
      assertEquals("language-not-supported", whistleErrors.single().code)

      whistle.startListening(
        VoiceRecognitionOptions(language = "en-US"),
        VoiceEventHandlers(onTranscript = { whistleTranscripts.add(it) }),
      )
      val speechFrame = FloatArray(8000) { 0.2f }
      val silenceFrame = FloatArray(16000) { 0.0f }
      whistle.feedAudioFrame(speechFrame, 16000)
      whistle.feedAudioFrame(silenceFrame, 16000)
      assertEquals(1, whistleTranscripts.size)
      assertTrue(whistleTranscripts.single().transcript.contains("en:Molecule\nCompose"))
      assertEquals(0.85, whistleTranscripts.single().confidence, 0.001)
      whistle.dispose()

      val seenLangs = mutableListOf<String?>()
      val whisperEn =
        WhisperVoiceProvider(
          transcriber = { _, lang, _ ->
            seenLangs.add(lang)
            OnDeviceTranscript("english only")
          },
          model = "onnx-community/whisper-base.en",
        )
      whisperEn.startListening(VoiceRecognitionOptions(language = "fr-FR"))
      whisperEn.feedAudioFrame(speechFrame, 16000)
      whisperEn.finishListeningAndDrain()
      assertEquals(listOf<String?>(null), seenLangs)

      val whisperMulti =
        WhisperVoiceProvider(
          transcriber = { _, lang, _ ->
            seenLangs.add(lang)
            OnDeviceTranscript("multilingual")
          },
          model = "onnx-community/whisper-base",
        )
      whisperMulti.startListening(VoiceRecognitionOptions(language = "de-DE"))
      whisperMulti.feedAudioFrame(speechFrame, 16000)
      whisperMulti.finishListeningAndDrain()
      assertEquals(listOf(null, "de"), seenLangs)

      val parakeetTranscripts = mutableListOf<VoiceTranscriptEvent>()
      val parakeet =
        ParakeetVoiceProvider(
          transcriber = { _, lang, _ ->
            assertNull(lang)
            OnDeviceTranscript("parakeet ok", confidence = 0.92)
          },
        )
      parakeet.startListening(
        VoiceRecognitionOptions(language = "en-US"),
        VoiceEventHandlers(onTranscript = { parakeetTranscripts.add(it) }),
      )
      parakeet.feedAudioFrame(speechFrame, 16000)
      parakeet.finishListeningAndDrain()
      assertEquals("parakeet ok", parakeetTranscripts.single().transcript)
      assertEquals(0.92, parakeetTranscripts.single().confidence)
    }

  private fun assertNotNullEmitStart(value: (() -> Unit)?) {
    assertTrue(value != null)
  }
}
