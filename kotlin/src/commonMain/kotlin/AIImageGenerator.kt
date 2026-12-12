package dev.molecule

import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlin.time.Clock
import kotlin.time.ExperimentalTime

enum class ImageSizePreset(
  val wire: String,
  val width: Int,
  val height: Int,
) {
  Square256("256x256", 256, 256),
  Square512("512x512", 512, 512),
  Square1024("1024x1024", 1024, 1024),
  Portrait1024x1792("1024x1792", 1024, 1792),
  Landscape1792x1024("1792x1024", 1792, 1024),
}

enum class ImageOutputFormat(
  val wire: String,
) {
  Png("png"),
  Jpeg("jpeg"),
  Webp("webp"),
}

enum class ImageQualityPreset(
  val wire: String,
) {
  Standard("standard"),
  Hd("hd"),
}

data class ImageGenerationRequest(
  val prompt: String,
  val negativePrompt: String? = null,
  val size: ImageSizePreset? = null,
  val count: Int? = null,
  val format: ImageOutputFormat? = null,
  val quality: ImageQualityPreset? = null,
  val model: String? = null,
  val style: String? = null,
)

data class GeneratedImage(
  val id: String,
  val url: String,
  val prompt: String,
  val revisedPrompt: String? = null,
  val width: Int = 1024,
  val height: Int = 1024,
  val createdAt: Long = 0L,
)

data class ImageGenerationConfig(
  val endpoint: String,
  val model: String? = null,
)

sealed interface ImageGenerationEvent {
  data object Started : ImageGenerationEvent

  data class Progress(
    val percent: Int,
    val message: String? = null,
  ) : ImageGenerationEvent

  data class Image(
    val image: GeneratedImage,
  ) : ImageGenerationEvent

  data class Done(
    val images: List<GeneratedImage>,
  ) : ImageGenerationEvent

  data class Error(
    val message: String,
  ) : ImageGenerationEvent
}

interface AIImageGeneratorProvider {
  val name: String

  suspend fun generate(
    request: ImageGenerationRequest,
    config: ImageGenerationConfig,
    onEvent: (ImageGenerationEvent) -> Unit,
  ): List<GeneratedImage>

  fun abort()

  suspend fun loadHistory(config: ImageGenerationConfig): List<GeneratedImage>

  suspend fun deleteImage(
    id: String,
    config: ImageGenerationConfig,
  )
}

val aiImageGeneratorKey = Key<AIImageGeneratorProvider>("ai-image-generator")

private fun normalizeGeneratedImage(
  obj: JsonObject,
  index: Int,
  fallbackWidth: Int,
  fallbackHeight: Int,
  nowMs: () -> Long,
): GeneratedImage =
  GeneratedImage(
    id = obj["id"]?.jsonPrimitive?.contentOrNull ?: "img-$index",
    url = obj["url"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    prompt = obj["prompt"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    revisedPrompt = obj["revisedPrompt"]?.jsonPrimitive?.contentOrNull,
    width = obj["width"]?.jsonPrimitive?.intOrNull ?: fallbackWidth,
    height = obj["height"]?.jsonPrimitive?.intOrNull ?: fallbackHeight,
    createdAt = obj["createdAt"]?.jsonPrimitive?.longOrNull ?: nowMs(),
  )

private fun parseImageEvent(
  raw: String,
  index: Int,
  fallbackWidth: Int,
  fallbackHeight: Int,
  nowMs: () -> Long,
): ImageGenerationEvent? {
  val obj = runCatching { Json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return null
  return when (obj["type"]?.jsonPrimitive?.contentOrNull) {
    "started" -> ImageGenerationEvent.Started
    "progress" ->
      ImageGenerationEvent.Progress(
        percent = obj["percent"]?.jsonPrimitive?.intOrNull ?: 0,
        message = obj["message"]?.jsonPrimitive?.contentOrNull,
      )
    "image" ->
      obj["image"]?.jsonObject?.let {
        ImageGenerationEvent.Image(normalizeGeneratedImage(it, index, fallbackWidth, fallbackHeight, nowMs))
      }
    "done" ->
      ImageGenerationEvent.Done(
        obj["images"]
          ?.jsonArray
          ?.mapIndexed { idx, el ->
            normalizeGeneratedImage(el.jsonObject, idx, fallbackWidth, fallbackHeight, nowMs)
          }.orEmpty(),
      )
    "error" -> ImageGenerationEvent.Error(obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty())
    else -> null
  }
}

@OptIn(ExperimentalTime::class)
class HttpImageGeneratorProvider(
  private val adapter: StreamingHttpAdapter,
  private val baseUrl: String = "",
  private val headers: Map<String, String> = emptyMap(),
  private val nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) : AIImageGeneratorProvider {
  override val name: String = "default"
  private var activeJob: Job? = null

  override suspend fun generate(
    request: ImageGenerationRequest,
    config: ImageGenerationConfig,
    onEvent: (ImageGenerationEvent) -> Unit,
  ): List<GeneratedImage> {
    activeJob?.cancel()
    val job = Job(currentCoroutineContext()[Job])
    activeJob = job
    val fallbackWidth = request.size?.width ?: 1024
    val fallbackHeight = request.size?.height ?: 1024
    val payload =
      buildJsonObject {
        put("prompt", request.prompt)
        request.negativePrompt?.takeIf { it.isNotEmpty() }?.let { put("negativePrompt", it) }
        request.size?.let { put("size", it.wire) }
        request.count?.let { put("count", it) }
        request.format?.let { put("format", it.wire) }
        request.quality?.let { put("quality", it.wire) }
        request.style?.takeIf { it.isNotEmpty() }?.let { put("style", it) }
        (request.model ?: config.model)?.let { put("model", it) }
      }
    val requestHeaders = mapOf("Content-Type" to "application/json") + headers
    try {
      val response = adapter.postStream("$baseUrl${config.endpoint}", requestHeaders, payload)
      if (job.isCancelled) return emptyList()
      if (!response.ok) {
        val parsedErr =
          runCatching {
            Json
              .parseToJsonElement(response.bodyText)
              .jsonObject["error"]
              ?.jsonPrimitive
              ?.contentOrNull
          }.getOrNull()
        onEvent(ImageGenerationEvent.Error(parsedErr ?: "HTTP ${response.status}: ${response.bodyText}"))
        return emptyList()
      }
      if (response.contentType.contains("text/event-stream", ignoreCase = true)) {
        val chunks = response.chunks
        if (chunks == null) {
          onEvent(ImageGenerationEvent.Error("No response body"))
          return emptyList()
        }
        val images = mutableListOf<GeneratedImage>()
        collectSseDataLines(chunks) { data ->
          if (job.isCancelled) throw CancellationException("Aborted")
          val event = parseImageEvent(data, images.size, fallbackWidth, fallbackHeight, nowMs) ?: return@collectSseDataLines
          if (event is ImageGenerationEvent.Image) images.add(event.image)
          onEvent(event)
        }
        return images
      }
      val parsed = Json.parseToJsonElement(response.bodyText).jsonObject
      val images =
        parsed["images"]
          ?.jsonArray
          ?.mapIndexed { idx, el ->
            normalizeGeneratedImage(el.jsonObject, idx, fallbackWidth, fallbackHeight, nowMs)
          }.orEmpty()
      onEvent(ImageGenerationEvent.Started)
      images.forEach { onEvent(ImageGenerationEvent.Image(it)) }
      onEvent(ImageGenerationEvent.Done(images))
      return images
    } catch (_: CancellationException) {
      return emptyList()
    } catch (err: Exception) {
      if (!job.isCancelled) {
        onEvent(ImageGenerationEvent.Error(err.message ?: "Image generation failed"))
      }
      return emptyList()
    } finally {
      job.complete()
      if (activeJob === job) activeJob = null
    }
  }

  override fun abort() {
    activeJob?.cancel()
    activeJob = null
  }

  override suspend fun loadHistory(config: ImageGenerationConfig): List<GeneratedImage> {
    val response = runCatching { adapter.getText("$baseUrl${config.endpoint}", headers) }.getOrNull() ?: return emptyList()
    if (!response.ok) return emptyList()
    val parsed = runCatching { Json.parseToJsonElement(response.bodyText).jsonObject }.getOrNull() ?: return emptyList()
    return parsed["images"]
      ?.jsonArray
      ?.mapIndexed { idx, el ->
        normalizeGeneratedImage(el.jsonObject, idx, 1024, 1024, nowMs)
      }.orEmpty()
  }

  override suspend fun deleteImage(
    id: String,
    config: ImageGenerationConfig,
  ) {
    adapter.delete("$baseUrl${config.endpoint}/${id.encodeURLParameter()}", headers)
  }
}
