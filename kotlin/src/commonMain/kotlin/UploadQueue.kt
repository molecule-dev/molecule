package dev.molecule
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.unit.dp
import io.ktor.client.HttpClient
import io.ktor.client.plugins.onUpload
import io.ktor.client.request.forms.MultiPartFormDataContent
import io.ktor.client.request.forms.formData
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.Headers
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.isSuccess
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.decodeToImageBitmap

enum class UploadStatus { Idle, Preparing, Uploading, Processing, Complete, Error, Cancelled }

data class UploadItem(
  val id: String,
  val file: PickedFile,
  val status: UploadStatus = UploadStatus.Idle,
  val progress: Int = 0,
  val error: String? = null,
  val result: String? = null,
  val preview: ImageBitmap? = null,
)

data class FileValidation(
  val maxSize: Int = Int.MAX_VALUE,
  val minSize: Int = 0,
  val types: List<String> = emptyList(),
  val extensions: List<String> = emptyList(),
  val maxFiles: Int = Int.MAX_VALUE,
  val custom: (UploadItem) -> String? = { null },
) {
  init {
    require(minSize in 0..maxSize && maxFiles >= 0)
  }

  fun errors(
    item: UploadItem,
    count: Int,
  ) = buildList {
    val file = item.file
    if (count >= maxFiles) add("fileUpload.tooMany")
    if (file.size < minSize) add("fileUpload.tooSmall")
    if (file.size > maxSize) add("fileUpload.tooLarge")
    if (file.name.isBlank() || file.name.any { it.isISOControl() || it in "\"/\\" }) add("fileUpload.badName")
    if (types.isNotEmpty() && !FilePickerOptions(types.joinToString(",")).accepts(file)) add("fileUpload.invalidType")
    if (extensions.isNotEmpty() && extensions.none { file.name.endsWith("." + it.trimStart('.'), true) }) add("fileUpload.invalidExtension")
    custom(item)?.let { add(it) }
  }
}

data class UploadDestination(
  val url: String,
  val method: HttpMethod = HttpMethod.Post,
  val fieldName: String = "file",
  val headers: Map<String, String> = emptyMap(),
  val additionalData: Map<String, String> = emptyMap(),
  val parseResponse: (String) -> String = {
    it
  },
) {
  init {
    require(method in listOf(HttpMethod.Post, HttpMethod.Put, HttpMethod.Patch))
    for (name in additionalData.keys + fieldName)require(name.isNotEmpty() && name.none { it.isISOControl() || it in "\"\\" })
  }
}

data class UploadEvents(
  val added: (List<UploadItem>) -> Unit = {},
  val removed: (UploadItem) -> Unit = {},
  val progress: (UploadItem) -> Unit = {},
  val complete: (UploadItem) -> Unit = {},
  val failed: (UploadItem) -> Unit = {},
  val finished: (List<UploadItem>) -> Unit = {},
  val rejected: (UploadItem, List<String>) -> Unit = { _, _ -> },
)

data class UploadOptions(
  val destination: UploadDestination,
  val validation: FileValidation = FileValidation(),
  val multiple: Boolean = true,
  val autoUpload: Boolean = false,
  val concurrency: Int = 3,
  val imagePreview: Boolean = false,
  val previewSize: Int = 200,
  val events: UploadEvents = UploadEvents(),
) {
  init {
    require(concurrency > 0 && previewSize > 0)
  }
}

fun interface UploadTransport {
  suspend fun send(
    destination: UploadDestination,
    file: PickedFile,
    bytes: ByteArray,
    progress: (Int) -> Unit,
  ): String
}

class KtorUploadTransport(
  private val client: HttpClient,
) : UploadTransport {
  override suspend fun send(
    destination: UploadDestination,
    file: PickedFile,
    bytes: ByteArray,
    progress: (Int) -> Unit,
  ): String {
    require(file.name.isNotBlank() && file.name.none { it.isISOControl() || it in "\"/\\" })
    val mime = ContentType.parse(file.type.ifBlank { "application/octet-stream" })
    val body =
      MultiPartFormDataContent(
        formData {
          for ((name, value)in destination.additionalData)append(name, value)
          append(
            destination.fieldName,
            bytes,
            Headers.build {
              append(HttpHeaders.ContentType, mime.toString())
              append(HttpHeaders.ContentDisposition, "filename=\"${file.name}\"")
            },
          )
        },
      )
    val response =
      client.request(destination.url) {
        method = destination.method
        destination.headers.forEach { (key, value) -> headers.append(key, value) }
        setBody(body)
        onUpload { sent, total -> if (total != null && total > 0) progress((100L * sent / total).toInt().coerceIn(0, 100)) }
      }
    if (!response.status.isSuccess()) throw RequestFailure(response.status.value)
    return response.bodyAsText()
  }
}

fun interface UploadProvider {
  fun create(
    scope: CoroutineScope,
    options: UploadOptions,
  ): UploadQueue
}

val uploadProviderKey = Key<UploadProvider>("file-upload")

/** Confine the queue to the host UI scope. Each attempt owns its updates until detached. */
class UploadQueue(
  private val scope: CoroutineScope,
  val options: UploadOptions,
  private val transport: UploadTransport,
) {
  var files by mutableStateOf<List<UploadItem>>(emptyList())
    private set
  private val waiting = linkedSetOf<String>()
  private val active = mutableMapOf<String, Job>()
  private var sequence = 0L
  private var disposed = false
  private var started = false
  val uploading get() = active.isNotEmpty()
  val progress get() = if (files.isEmpty())0 else files.sumOf { it.progress } / files.size

  fun get(id: String) = files.find { it.id == id }

  private fun update(item: UploadItem) {
    files = files.map { if (it.id == item.id) item else it }
  }

  fun add(picked: List<PickedFile>): List<UploadItem> {
    check(!disposed)
    val accepted = mutableListOf<UploadItem>()
    for (file in picked) {
      val item = UploadItem((++sequence).toString(), file)
      val errors = options.validation.errors(item, files.size).toMutableList()
      if (!options.multiple && files.isNotEmpty()) errors.add("fileUpload.single")
      if (errors.isEmpty()) {
        files = files + item
        accepted.add(item)
      } else {
        options.events.rejected(item, errors)
      }
    }
    if (accepted.isNotEmpty()) {
      options.events.added(accepted)
      if (options.autoUpload) upload()
    }
    return accepted
  }

  fun upload() {
    check(!disposed)
    waiting.addAll(files.filter { it.status == UploadStatus.Idle }.map { it.id })
    if (waiting.isNotEmpty()) started = true
    pump()
  }

  private fun pump() {
    while (!disposed && waiting.isNotEmpty() && active.size < options.concurrency) {
      val id = waiting.first()
      waiting.remove(id)
      val item = get(id) ?: continue
      update(item.copy(status = UploadStatus.Preparing))
      val job = scope.launch(start = CoroutineStart.LAZY) { attempt(item) }
      active[id] = job
      job.start()
    }
    if (started && active.isEmpty() && waiting.isEmpty()) {
      started = false
      if (!disposed) options.events.finished(files)
    }
  }

  private suspend fun attempt(item: UploadItem) {
    val job = currentCoroutineContext()[Job]
    val id = item.id
    try {
      val bytes = item.file.bytes(options.validation.maxSize)
      currentCoroutineContext().ensureActive()
      val preview =
        if (options.imagePreview && item.file.type.startsWith("image/")) {
          runCatching {
            bytes.decodeToImageBitmap()
          }.getOrNull()
        } else {
          null
        }
      update(item.copy(status = UploadStatus.Uploading, preview = preview))
      val raw =
        transport.send(options.destination, item.file, bytes) { percent ->
          if (active[id] === job) {
            val next = get(id)?.copy(progress = percent.coerceIn(0, 100))
            if (next != null) {
              update(next)
              options.events.progress(next)
            }
          }
        }
      currentCoroutineContext().ensureActive()
      val processing = get(id)?.copy(status = UploadStatus.Processing, progress = 100) ?: return
      update(processing)
      val result = options.destination.parseResponse(raw)
      val done = processing.copy(status = UploadStatus.Complete, result = result)
      update(done)
      options.events.complete(done)
    } catch (e: CancellationException) {
      if (active[id] === job) update(item.copy(status = UploadStatus.Cancelled))
      throw e
    } catch (e: Exception) {
      if (active[id] === job) {
        val failed = item.copy(status = UploadStatus.Error, error = e.message ?: e::class.simpleName)
        update(failed)
        options.events.failed(failed)
      }
    } finally {
      if (active[id] === job) {
        active.remove(id)
        pump()
      }
    }
  }

  private fun detach(id: String) {
    waiting.remove(id)
    active.remove(id)?.cancel()
  }

  fun cancel(id: String) {
    val item = get(id) ?: return
    if (id in active || item.status == UploadStatus.Idle) {
      detach(id)
      update(item.copy(status = UploadStatus.Cancelled))
      pump()
    }
  }

  fun cancelAll() {
    waiting.clear()
    files.map { it.id }.forEach { cancel(it) }
  }

  fun retry(id: String) {
    check(!disposed)
    val item = get(id) ?: return
    if (item.status != UploadStatus.Error && item.status != UploadStatus.Cancelled) return
    update(UploadItem(id, item.file))
    waiting.add(id)
    started = true
    pump()
  }

  fun retryAll() {
    files.map { it.id }.forEach { retry(it) }
  }

  fun remove(id: String) {
    val item = get(id) ?: return
    detach(id)
    files = files.filterNot { it.id == id }
    options.events.removed(item)
    pump()
  }

  fun clear() {
    waiting.clear()
    files.map { it.id }.forEach { remove(it) }
  }

  fun destroy() {
    disposed = true
    waiting.clear()
    active.values.toList().forEach { it.cancel() }
    active.clear()
    started = false
    files = emptyList()
  }
}

fun Registry.setUploadProvider(provider: UploadProvider) = bond(uploadProviderKey, provider)

fun Registry.hasUploadProvider(): Boolean = isBonded(uploadProviderKey)

fun Registry.getUploadProvider(): UploadProvider = getProvider(uploadProviderKey)

fun Registry.createUploader(
  scope: CoroutineScope,
  options: UploadOptions,
): UploadQueue = getUploadProvider().create(scope, options)

@Composable
fun MoleculeUploadQueue(queue: UploadQueue) {
  for (item in queue.files) {
    Column {
      Text(item.file.name)
      item.preview?.let {
        Image(it, item.file.name, Modifier.sizeIn(maxWidth = queue.options.previewSize.dp, maxHeight = queue.options.previewSize.dp))
      }
      LinearProgressIndicator(progress = { item.progress / 100f })
      when (item.status) {
        UploadStatus.Cancelled, UploadStatus.Error -> TextButton({ queue.retry(item.id) }) { Text(t("common.retry", "Retry")) }
        UploadStatus.Complete -> Text(t("fileUpload.complete", "Uploaded"))
        else -> TextButton({ queue.cancel(item.id) }) { Text(t("common.cancel", "Cancel")) }
      }
      TextButton({ queue.remove(item.id) }) { Text(t("common.remove", "Remove")) }
    }
  }
}
