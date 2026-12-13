@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.type
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.abs
import kotlin.math.roundToLong
import kotlin.time.Instant
import androidx.compose.ui.input.key.Key as ComposeKey

// ============================================================================
// 18. @molecule/app-file-picker-expo
// ============================================================================

/**
 * Translates an HTML `accept` filter into native Expo document-picker MIME types.
 * Pure MIME types and MIME wildcards (e.g. `image/*`, `application/pdf`) are forwarded;
 * any extension token (e.g. `.pdf`) or wildcard `*` falls back to `["*/*"]` so the
 * native chooser does not hide matching files before authoritative filtering runs.
 */
fun chooserTypes(accept: String): List<String> {
  val tokens =
    accept
      .split(',')
      .map { it.trim() }
      .filter { it.isNotEmpty() }
  if (tokens.isEmpty()) return listOf("*/*")
  for (token in tokens) {
    if (token == "*" || token == "*/*" || token.startsWith(".") || '/' !in token) {
      return listOf("*/*")
    }
  }
  return tokens.distinct()
}

data class ExpoDocumentAsset(
  val uri: String,
  val name: String,
  val size: Long? = null,
  val mimeType: String? = null,
)

data class ExpoDocumentPickerResult(
  val canceled: Boolean = false,
  val assets: List<ExpoDocumentAsset> = emptyList(),
)

data class ExpoFileInfo(
  val exists: Boolean,
  val isDirectory: Boolean = false,
  val size: Long? = null,
)

interface ExpoDocumentPickerDriver {
  suspend fun getDocumentAsync(
    types: List<String>,
    multiple: Boolean,
    copyToCacheDirectory: Boolean = true,
  ): ExpoDocumentPickerResult

  suspend fun getInfoAsync(uri: String): ExpoFileInfo

  suspend fun readAsBase64Async(uri: String): String
}

/** React Native FormData part descriptor (`{ uri, name, type }`). */
data class ExpoFormPart(
  val uri: String,
  val name: String,
  val type: String,
)

/** Associates a [PickedFile] with its native Expo URI for `appendTo` native FormData uploads. */
data class ExpoPickedFileHandle(
  val uri: String,
  val file: PickedFile,
) {
  fun appendTo(
    form: MutableList<Pair<String, ExpoFormPart>>,
    fieldName: String,
  ): ExpoFormPart {
    val part =
      ExpoFormPart(
        uri = uri,
        name = file.name,
        type = file.type.ifBlank { "application/octet-stream" },
      )
    form += fieldName to part
    return part
  }
}

private fun decodeStandardBase64(input: String): ByteArray {
  val cleaned = input.filter { !it.isWhitespace() }
  if (cleaned.isEmpty()) return ByteArray(0)
  val lookup = IntArray(128) { -1 }
  val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  for (i in alphabet.indices) {
    lookup[alphabet[i].code] = i
  }
  lookup['-'.code] = 62
  lookup['_'.code] = 63

  val out = mutableListOf<Byte>()
  var buffer = 0
  var bits = 0
  for (ch in cleaned) {
    if (ch == '=') break
    val code = ch.code
    val value = if (code in 0..127) lookup[code] else -1
    if (value < 0) {
      throw IllegalArgumentException("Invalid base64 character '$ch'")
    }
    buffer = (buffer shl 6) or value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out += ((buffer shr bits) and 0xFF).toByte()
    }
  }
  return out.toByteArray()
}

class ExpoFilePickerProvider(
  private val driver: ExpoDocumentPickerDriver,
  val copyToCacheDirectory: Boolean = true,
) : FilePickerProvider {
  val name: String = "expo"
  private var recentHandles: List<ExpoPickedFileHandle> = emptyList()

  val lastPickedHandles: List<ExpoPickedFileHandle>
    get() = recentHandles

  override suspend fun pickFiles(options: FilePickerOptions): List<PickedFile> {
    val types = chooserTypes(options.accept)
    val result =
      try {
        driver.getDocumentAsync(
          types = types,
          multiple = options.multiple,
          copyToCacheDirectory = copyToCacheDirectory,
        )
      } catch (c: CancellationException) {
        throw c
      } catch (e: I18nError) {
        throw e
      } catch (e: Throwable) {
        throw I18nError(
          i18nKey = "filePicker.error.pickFailed",
          fallback = "Could not pick files: {{reason}}",
          i18nValues = mapOf("reason" to (e.message ?: "unknown")),
          cause = e,
        )
      }

    if (result.canceled || result.assets.isEmpty()) {
      recentHandles = emptyList()
      return emptyList()
    }

    val handlesByFile = linkedMapOf<PickedFile, ExpoPickedFileHandle>()
    val built =
      result.assets.map { asset ->
        val resolvedSize = resolveAssetSize(asset)
        val mime = asset.mimeType?.trim()?.takeIf { it.isNotEmpty() } ?: "application/octet-stream"
        val picked =
          PickedFile(
            name = asset.name,
            size = resolvedSize,
            type = mime,
            read = {
              try {
                decodeStandardBase64(driver.readAsBase64Async(asset.uri))
              } catch (c: CancellationException) {
                throw c
              } catch (e: I18nError) {
                throw e
              } catch (e: Throwable) {
                throw I18nError(
                  i18nKey = "filePicker.error.readFailed",
                  fallback = "Could not read picked file '{{name}}'.",
                  i18nValues = mapOf("name" to asset.name),
                  cause = e,
                )
              }
            },
          )
        handlesByFile[picked] = ExpoPickedFileHandle(uri = asset.uri, file = picked)
        picked
      }

    val selected = options.select(built)
    recentHandles = selected.mapNotNull { handlesByFile[it] }
    return selected
  }

  private suspend fun resolveAssetSize(asset: ExpoDocumentAsset): Long {
    val reported = asset.size
    if (reported != null && reported >= 0L) {
      return reported
    }
    val info =
      try {
        driver.getInfoAsync(asset.uri)
      } catch (c: CancellationException) {
        throw c
      } catch (e: Throwable) {
        throw I18nError(
          i18nKey = "filePicker.error.statFailed",
          fallback = "Could not inspect picked file '{{name}}'.",
          i18nValues = mapOf("name" to asset.name),
          cause = e,
        )
      }
    val statSize = info.size
    if (!info.exists || info.isDirectory || statSize == null || statSize < 0L) {
      throw I18nError(
        i18nKey = "filePicker.error.invalidFile",
        fallback = "Picked file '{{name}}' is unavailable or has an invalid size.",
        i18nValues = mapOf("name" to asset.name),
      )
    }
    return statSize
  }
}

fun createExpoFilePickerProvider(
  driver: ExpoDocumentPickerDriver,
  copyToCacheDirectory: Boolean = true,
): ExpoFilePickerProvider = ExpoFilePickerProvider(driver, copyToCacheDirectory)

// ============================================================================
// 19. @molecule/app-file-upload-filepond
// ============================================================================

data class FilepondConfig(
  val timeoutMs: Long = 0L,
  val maxConcurrent: Int = 3,
  val defaultFieldName: String = "file",
  val previewMaxSize: Int = 200,
) {
  init {
    require(timeoutMs >= 0L) { "timeoutMs must be non-negative" }
    require(maxConcurrent > 0) { "maxConcurrent must be positive" }
    require(previewMaxSize > 0) { "previewMaxSize must be positive" }
  }
}

/**
 * Abortable transport contract for FilePond uploads.
 * Implementations invoke [onRegisterAbort] with an abort hook that cancels in-flight I/O.
 */
fun interface FilepondAbortableTransport {
  suspend fun send(
    destination: UploadDestination,
    file: PickedFile,
    bytes: ByteArray,
    onProgress: (Int) -> Unit,
    onRegisterAbort: (() -> Unit) -> Unit,
  ): String
}

private val defaultFilepondValidationMessages =
  mapOf(
    "fileUpload.tooMany" to "Maximum number of files exceeded",
    "fileUpload.tooSmall" to "File is smaller than the minimum allowed size",
    "fileUpload.tooLarge" to "File exceeds the maximum allowed size",
    "fileUpload.badName" to "File name is invalid",
    "fileUpload.invalidType" to "File type is not accepted",
    "fileUpload.invalidExtension" to "File extension is not accepted",
    "fileUpload.single" to "Only one file can be uploaded at a time",
  )

/** Parses a JSON upload response string or falls back cleanly to raw text. */
fun parseFilepondResponse(raw: String): String {
  val trimmed = raw.trim()
  if (trimmed.isEmpty()) return ""
  return try {
    Json.parseToJsonElement(trimmed).toString()
  } catch (_: Throwable) {
    raw
  }
}

private val filepondPendingStatuses =
  setOf(
    UploadStatus.Idle,
    UploadStatus.Preparing,
    UploadStatus.Uploading,
    UploadStatus.Processing,
  )

/**
 * Headless FilePond upload engine preserving the critical cancel-before-abort invariant:
 * `cancel`, `remove`, `clear`, and `destroy` always transition `status = Cancelled` BEFORE
 * calling the transport's `abort()` hook so synchronous abort callbacks never emit spurious
 * `onError` (`failed`) notifications.
 */
class FilepondSession(
  private val scope: CoroutineScope,
  val options: UploadOptions,
  val config: FilepondConfig,
  private val transport: FilepondAbortableTransport,
  private val i18n: I18nProvider? = null,
) {
  private val items = mutableListOf<UploadItem>()
  private val waiting = linkedSetOf<String>()
  private val activeJobs = mutableMapOf<String, Job>()
  private val abortHooks = mutableMapOf<String, () -> Unit>()
  private var sequence: Long = 0L
  private var disposed: Boolean = false
  private var startedBatch: Boolean = false

  val files: List<UploadItem>
    get() = items.toList()

  val uploading: Boolean
    get() = activeJobs.isNotEmpty()

  val progress: Int
    get() = if (items.isEmpty()) 0 else items.sumOf { it.progress } / items.size

  fun get(id: String): UploadItem? = items.firstOrNull { it.id == id }

  fun isAllComplete(): Boolean = items.none { it.status in filepondPendingStatuses }

  private fun localizeValidation(key: String): String {
    val fallback = defaultFilepondValidationMessages[key] ?: key
    return i18n?.t(key, TranslateOptions(defaultValue = fallback)) ?: fallback
  }

  private fun update(next: UploadItem) {
    val idx = items.indexOfFirst { it.id == next.id }
    if (idx >= 0) {
      items[idx] = next
    }
  }

  fun add(picked: List<PickedFile>): List<UploadItem> {
    check(!disposed) { "FilepondSession has been destroyed." }
    val accepted = mutableListOf<UploadItem>()
    for (file in picked) {
      val item = UploadItem(id = (++sequence).toString(), file = file)
      val rawErrors = options.validation.errors(item, items.size).toMutableList()
      if (!options.multiple && items.isNotEmpty()) {
        rawErrors += "fileUpload.single"
      }
      if (rawErrors.isEmpty()) {
        items += item
        accepted += item
      } else {
        options.events.rejected(item, rawErrors.map { localizeValidation(it) })
      }
    }
    if (accepted.isNotEmpty()) {
      options.events.added(accepted)
      if (options.autoUpload) upload()
    }
    return accepted
  }

  fun upload() {
    check(!disposed) { "FilepondSession has been destroyed." }
    for (item in items) {
      if (item.status == UploadStatus.Idle) {
        waiting += item.id
      }
    }
    if (waiting.isNotEmpty()) startedBatch = true
    pump()
  }

  private fun pump() {
    val limit = options.concurrency.coerceAtLeast(1)
    while (!disposed && waiting.isNotEmpty() && activeJobs.size < limit) {
      val id = waiting.first()
      waiting.remove(id)
      val item = get(id) ?: continue
      if (item.status != UploadStatus.Idle) continue
      update(item.copy(status = UploadStatus.Preparing))
      val job = scope.launch(start = CoroutineStart.LAZY) { runAttempt(id) }
      activeJobs[id] = job
      job.start()
    }
    checkAllComplete()
  }

  private fun checkAllComplete() {
    if (startedBatch && !disposed && activeJobs.isEmpty() && waiting.isEmpty() && isAllComplete()) {
      startedBatch = false
      options.events.finished(files)
    }
  }

  private suspend fun runAttempt(id: String) {
    val job = currentCoroutineContext()[Job]
    val initialItem = get(id) ?: return
    try {
      val bytes = initialItem.file.bytes(options.validation.maxSize)
      currentCoroutineContext().ensureActive()
      val current = get(id) ?: return
      if (current.status == UploadStatus.Cancelled) return
      update(current.copy(status = UploadStatus.Uploading))

      val executeSend: suspend () -> String = {
        transport.send(
          destination = options.destination,
          file = initialItem.file,
          bytes = bytes,
          onProgress = { percent ->
            val live = get(id)
            if (activeJobs[id] === job && live != null && live.status == UploadStatus.Uploading) {
              val next = live.copy(progress = percent.coerceIn(0, 100))
              update(next)
              options.events.progress(next)
            }
          },
          onRegisterAbort = { hook ->
            if (activeJobs[id] === job) {
              abortHooks[id] = hook
            }
          },
        )
      }

      val raw =
        if (config.timeoutMs > 0L) {
          try {
            withTimeout(config.timeoutMs) { executeSend() }
          } catch (timeout: TimeoutCancellationException) {
            abortHooks.remove(id)?.invoke()
            throw IllegalStateException("Upload timed out", timeout)
          }
        } else {
          executeSend()
        }

      currentCoroutineContext().ensureActive()
      val latest = get(id) ?: return
      if (latest.status == UploadStatus.Cancelled || activeJobs[id] !== job) return
      val processing = latest.copy(status = UploadStatus.Processing, progress = 100)
      update(processing)
      val normalized = parseFilepondResponse(raw)
      val parsed = options.destination.parseResponse(normalized)
      val complete = processing.copy(status = UploadStatus.Complete, result = parsed)
      update(complete)
      options.events.complete(complete)
    } catch (c: CancellationException) {
      val live = get(id)
      if (activeJobs[id] === job && live != null && live.status != UploadStatus.Cancelled) {
        update(live.copy(status = UploadStatus.Cancelled))
      }
      throw c
    } catch (e: Throwable) {
      val live = get(id)
      // Critical invariant: if status is already Cancelled or item was removed, NEVER emit onError.
      if (activeJobs[id] === job && live != null && live.status != UploadStatus.Cancelled) {
        val failed = live.copy(status = UploadStatus.Error, error = e.message ?: e::class.simpleName)
        update(failed)
        options.events.failed(failed)
      }
    } finally {
      if (activeJobs[id] === job) {
        activeJobs.remove(id)
        abortHooks.remove(id)
        pump()
      }
    }
  }

  private fun cancelBeforeAbort(id: String) {
    waiting.remove(id)
    val item = get(id)
    if (item != null) {
      update(item.copy(status = UploadStatus.Cancelled))
    }
    val hook = abortHooks.remove(id)
    val job = activeJobs.remove(id)
    hook?.invoke()
    job?.cancel()
  }

  fun cancel(id: String) {
    val item = get(id) ?: return
    if (id in activeJobs || item.status in filepondPendingStatuses) {
      cancelBeforeAbort(id)
      pump()
    }
  }

  fun cancelAll() {
    waiting.clear()
    for (id in items.map { it.id }) {
      cancel(id)
    }
  }

  fun removeFile(id: String) {
    val item = get(id) ?: return
    // Mark Cancelled BEFORE aborting so synchronous abort handlers cannot trigger onError.
    cancelBeforeAbort(id)
    items.removeAll { it.id == id }
    options.events.removed(item.copy(status = UploadStatus.Cancelled))
    pump()
  }

  fun clearFiles() {
    waiting.clear()
    for (id in items.map { it.id }) {
      removeFile(id)
    }
  }

  fun retry(id: String) {
    check(!disposed) { "FilepondSession has been destroyed." }
    val item = get(id) ?: return
    if (item.status != UploadStatus.Error && item.status != UploadStatus.Cancelled) return
    update(UploadItem(id = id, file = item.file, status = UploadStatus.Idle, progress = 0))
    if (options.autoUpload) {
      waiting += id
      startedBatch = true
      pump()
    }
  }

  fun retryAll() {
    check(!disposed) { "FilepondSession has been destroyed." }
    var resetAny = false
    for (item in items.toList()) {
      if (item.status == UploadStatus.Error || item.status == UploadStatus.Cancelled) {
        update(UploadItem(id = item.id, file = item.file, status = UploadStatus.Idle, progress = 0))
        if (options.autoUpload) {
          waiting += item.id
        }
        resetAny = true
      }
    }
    if (resetAny && options.autoUpload) {
      startedBatch = true
      pump()
    }
  }

  fun destroy() {
    if (disposed) return
    disposed = true
    waiting.clear()
    for (id in items.map { it.id }) {
      cancelBeforeAbort(id)
    }
    activeJobs.clear()
    abortHooks.clear()
    startedBatch = false
    items.clear()
  }
}

class FilepondUploadProvider(
  val config: FilepondConfig = FilepondConfig(),
  private val transport: UploadTransport = UploadTransport { _, _, _, _ -> "{}" },
  private val abortableTransport: FilepondAbortableTransport? = null,
  private val i18n: I18nProvider? = null,
) : UploadProvider {
  val name: String = "filepond"

  private fun effectiveAbortableTransport(): FilepondAbortableTransport =
    abortableTransport
      ?: FilepondAbortableTransport { destination, file, bytes, onProgress, _ ->
        transport.send(destination, file, bytes, onProgress)
      }

  override fun create(
    scope: CoroutineScope,
    options: UploadOptions,
  ): UploadQueue {
    val timeoutWrapped =
      UploadTransport { destination, file, bytes, progress ->
        if (config.timeoutMs > 0L) {
          try {
            withTimeout(config.timeoutMs) {
              transport.send(destination, file, bytes, progress)
            }
          } catch (timeout: TimeoutCancellationException) {
            throw IllegalStateException("Upload timed out", timeout)
          }
        } else {
          transport.send(destination, file, bytes, progress)
        }
      }
    return UploadQueue(scope, options, timeoutWrapped)
  }

  fun createSession(
    scope: CoroutineScope,
    options: UploadOptions,
  ): FilepondSession =
    FilepondSession(
      scope = scope,
      options = options,
      config = config,
      transport = effectiveAbortableTransport(),
      i18n = i18n,
    )
}

fun createFilepondProvider(
  config: FilepondConfig = FilepondConfig(),
  transport: UploadTransport = UploadTransport { _, _, _, _ -> "{}" },
  abortableTransport: FilepondAbortableTransport? = null,
  i18n: I18nProvider? = null,
): FilepondUploadProvider = FilepondUploadProvider(config, transport, abortableTransport, i18n)

// ============================================================================
// 20. @molecule/app-gallery-photoswipe
// ============================================================================

data class PhotoSwipeConfig(
  val zoomable: Boolean = true,
  val showCounter: Boolean = true,
)

data class PhotoSwipeSlide(
  val src: String,
  val w: Int,
  val h: Int,
  val msrc: String? = null,
  val alt: String? = null,
  val caption: String? = null,
)

data class PhotoSwipeInitOptions(
  val dataSource: List<PhotoSwipeSlide>,
  val index: Int,
  val zoom: Boolean,
  val counter: Boolean,
)

/** Per-gallery PhotoSwipe options allowing nullable overrides over [PhotoSwipeConfig]. */
data class PhotoSwipeGalleryOptions(
  val items: List<GalleryItem>,
  val startIndex: Int = 0,
  val onClose: () -> Unit = {},
  val showThumbnails: Boolean = true,
  val showCounter: Boolean? = null,
  val zoomable: Boolean? = null,
)

interface PhotoSwipeLightboxDriver {
  fun init()

  fun loadAndOpen(index: Int)

  fun goTo(index: Int)

  fun close()

  fun destroy()

  fun onClose(handler: () -> Unit)

  fun onChange(handler: (Int) -> Unit)
}

class InMemoryPhotoSwipeDriver(
  val initOptions: PhotoSwipeInitOptions,
) : PhotoSwipeLightboxDriver {
  var initialized: Boolean = false
    private set
  var opened: Boolean = false
    private set
  var destroyed: Boolean = false
    private set
  var activeIndex: Int = initOptions.index
    private set
  val goToHistory: MutableList<Int> = mutableListOf()
  private var closeHandler: (() -> Unit)? = null
  private var changeHandler: ((Int) -> Unit)? = null

  override fun init() {
    initialized = true
  }

  override fun loadAndOpen(index: Int) {
    opened = true
    activeIndex = index
    changeHandler?.invoke(index)
  }

  override fun goTo(index: Int) {
    goToHistory += index
    activeIndex = index
    changeHandler?.invoke(index)
  }

  override fun close() {
    opened = false
    closeHandler?.invoke()
  }

  override fun destroy() {
    opened = false
    destroyed = true
  }

  override fun onClose(handler: () -> Unit) {
    closeHandler = handler
  }

  override fun onChange(handler: (Int) -> Unit) {
    changeHandler = handler
  }
}

class PhotoSwipeGalleryInstance internal constructor(
  val items: List<GalleryItem>,
  startIndex: Int,
  private val onCloseCallback: () -> Unit,
  val resolvedZoomable: Boolean,
  val resolvedShowCounter: Boolean,
  private val driverFactory: (PhotoSwipeInitOptions) -> PhotoSwipeLightboxDriver,
) : GalleryInstance {
  val slides: List<PhotoSwipeSlide> =
    items.map { item ->
      PhotoSwipeSlide(
        src = item.src,
        w = item.width,
        h = item.height,
        msrc = item.thumbnail,
        alt = item.alt,
        caption = item.caption,
      )
    }

  private var indexState: Int =
    if (items.isEmpty()) 0 else startIndex.coerceIn(0, items.lastIndex)
  private var openState: Boolean = false
  private var driver: PhotoSwipeLightboxDriver? = null
  private var driverInitCount: Int = 0
  private var lastInitOptions: PhotoSwipeInitOptions? = null

  override val currentIndex: Int
    get() = indexState

  override val isOpen: Boolean
    get() = openState

  val initCount: Int
    get() = driverInitCount

  val initOptions: PhotoSwipeInitOptions?
    get() = lastInitOptions

  override fun open(index: Int?) {
    if (items.isEmpty()) return
    val targetIndex =
      if (index != null) {
        index.coerceIn(0, items.lastIndex)
      } else {
        indexState
      }
    if (openState) {
      // Calling open(index) while already open navigates via goTo instead of stacking a new instance.
      goTo(targetIndex)
      return
    }
    indexState = targetIndex
    val opts =
      PhotoSwipeInitOptions(
        dataSource = slides,
        index = targetIndex,
        zoom = resolvedZoomable,
        counter = resolvedShowCounter,
      )
    lastInitOptions = opts
    val instance = driverFactory(opts)
    driverInitCount += 1
    driver = instance
    instance.onChange { newIdx ->
      if (newIdx in items.indices) {
        indexState = newIdx
      }
    }
    instance.onClose {
      openState = false
      driver = null
      onCloseCallback()
    }
    instance.init()
    openState = true
    instance.loadAndOpen(targetIndex)
  }

  override fun close() {
    val activeDriver = driver
    if (activeDriver != null && openState) {
      activeDriver.close()
      activeDriver.destroy()
      driver = null
      openState = false
    } else {
      // PhotoSwipe invariant: close() when already closed (or never opened) still fires onClose.
      openState = false
      activeDriver?.destroy()
      driver = null
      onCloseCallback()
    }
  }

  override fun next() {
    if (indexState + 1 in items.indices) {
      goTo(indexState + 1)
    }
  }

  override fun previous() {
    if (indexState - 1 in items.indices) {
      goTo(indexState - 1)
    }
  }

  override fun goTo(index: Int) {
    if (index !in items.indices) return
    indexState = index
    if (openState) {
      driver?.goTo(index)
    }
  }
}

class PhotoSwipeGalleryProvider(
  val config: PhotoSwipeConfig = PhotoSwipeConfig(),
  private val driverFactory: ((PhotoSwipeInitOptions) -> PhotoSwipeLightboxDriver)? = null,
) : GalleryProvider {
  override val name: String = "photoswipe"

  private fun resolveFactory(): (PhotoSwipeInitOptions) -> PhotoSwipeLightboxDriver =
    driverFactory ?: { opts -> InMemoryPhotoSwipeDriver(opts) }

  override fun createGallery(options: GalleryOptions): PhotoSwipeGalleryInstance =
    PhotoSwipeGalleryInstance(
      items = options.items.toList(),
      startIndex = options.startIndex,
      onCloseCallback = options.onClose,
      resolvedZoomable = if (!options.zoomable) false else config.zoomable,
      resolvedShowCounter = if (!options.showCounter) false else config.showCounter,
      driverFactory = resolveFactory(),
    )

  fun createGallery(options: PhotoSwipeGalleryOptions): PhotoSwipeGalleryInstance =
    PhotoSwipeGalleryInstance(
      items = options.items.toList(),
      startIndex = options.startIndex,
      onCloseCallback = options.onClose,
      resolvedZoomable = options.zoomable ?: config.zoomable,
      resolvedShowCounter = options.showCounter ?: config.showCounter,
      driverFactory = resolveFactory(),
    )
}

fun createPhotoSwipeProvider(
  config: PhotoSwipeConfig = PhotoSwipeConfig(),
  driverFactory: ((PhotoSwipeInitOptions) -> PhotoSwipeLightboxDriver)? = null,
): PhotoSwipeGalleryProvider = PhotoSwipeGalleryProvider(config, driverFactory)

// ============================================================================
// 21. @molecule/app-http-axios
// ============================================================================

/**
 * Joins [baseURL] and [url] while deduplicating a shared base-path prefix
 * (e.g. `baseURL = "https://host/api"` or `"/api"` with `url = "/api/users"` -> `"https://host/api/users"`).
 */
fun dedupeBasePathUrl(
  baseURL: String,
  url: String,
): String {
  if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("//")) {
    return url
  }
  val cleanBase = baseURL.trimEnd('/')
  if (cleanBase.isEmpty()) return url
  if (url.isEmpty()) return cleanBase
  val cleanPath = if (url.startsWith('/')) url else "/$url"

  val basePathPrefix = extractUrlPathPrefix(cleanBase)
  if (basePathPrefix.isNotEmpty() &&
    (cleanPath == basePathPrefix || cleanPath.startsWith("$basePathPrefix/") || cleanPath.startsWith("$basePathPrefix?"))
  ) {
    return cleanBase + cleanPath.removePrefix(basePathPrefix)
  }
  return cleanBase + cleanPath
}

private fun extractUrlPathPrefix(cleanBase: String): String {
  val schemeIdx = cleanBase.indexOf("://")
  val pathStart =
    if (schemeIdx >= 0) {
      val slash = cleanBase.indexOf('/', schemeIdx + 3)
      if (slash < 0) return "" else slash
    } else if (cleanBase.startsWith('/')) {
      0
    } else {
      return ""
    }
  val path =
    cleanBase
      .substring(pathStart)
      .substringBefore('?')
      .substringBefore('#')
      .trimEnd('/')
  return if (path.isEmpty() || path == "/") "" else path
}

private fun axiosMergeHeaders(
  base: Map<String, String>,
  overrides: Map<String, String>,
): Map<String, String> {
  val result = linkedMapOf<String, String>()
  val indexByLower = mutableMapOf<String, String>()

  fun putAll(source: Map<String, String>) {
    for ((k, v) in source) {
      val lower = k.lowercase()
      val existingKey = indexByLower[lower]
      if (existingKey != null && existingKey != k) {
        result.remove(existingKey)
      }
      indexByLower[lower] = k
      result[k] = v
    }
  }
  putAll(base)
  putAll(overrides)
  return result
}

private fun axiosFindHeader(
  headers: Map<String, String>,
  name: String,
): String? = headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value

private fun axiosAppendQueryParams(
  url: String,
  params: Map<String, String?>,
): String {
  val entries = params.entries.filter { it.value != null }
  if (entries.isEmpty()) return url
  val query = entries.joinToString("&") { (k, v) -> "${axiosEncodeUrlPart(k)}=${axiosEncodeUrlPart(v.orEmpty())}" }
  val sep = if ('?' in url) "&" else "?"
  return "$url$sep$query"
}

private fun axiosEncodeUrlPart(value: String): String {
  val bytes = value.encodeToByteArray()
  val sb = StringBuilder(bytes.size)
  for (b in bytes) {
    val c = b.toInt() and 0xFF
    val unreserved =
      (c in 'a'.code..'z'.code) ||
        (c in 'A'.code..'Z'.code) ||
        (c in '0'.code..'9'.code) ||
        c == '-'.code ||
        c == '_'.code ||
        c == '.'.code ||
        c == '~'.code
    if (unreserved) {
      sb.append(c.toChar())
    } else {
      sb.append('%')
      sb.append(c.toString(16).uppercase().padStart(2, '0'))
    }
  }
  return sb.toString()
}

data class AxiosHttpClientConfig(
  val baseURL: String = "",
  val defaultHeaders: Map<String, String> = emptyMap(),
  val timeoutMs: Long? = 30_000L,
  val withCredentials: Boolean = false,
  val authScheme: String = "Bearer",
  val retry: RetryOptions? = DEFAULT_RETRY_OPTIONS,
  val retryEnabled: Boolean = true,
  val useFetchAdapterForKeepalive: Boolean = true,
)

data class AxiosAdapterRequest(
  val config: HttpRequestConfig,
  val adapter: String,
  val keepalive: Boolean,
  val timeoutMs: Long?,
)

fun interface AxiosAdapter {
  suspend fun send(request: AxiosAdapterRequest): RawHttpResponse
}

class AxiosHttpClient(
  val config: AxiosHttpClientConfig = AxiosHttpClientConfig(),
  private val adapter: AxiosAdapter,
  private val authGate: AuthGateController? = null,
  private val keepaliveTracker: KeepaliveTracker = KeepaliveTracker(),
  private val delayFn: suspend (Long) -> Unit = { delay(it) },
) : AppHttpClient {
  constructor(
    config: AxiosHttpClientConfig = AxiosHttpClientConfig(),
    executor: RawHttpExecutor,
    authGate: AuthGateController? = null,
    keepaliveTracker: KeepaliveTracker = KeepaliveTracker(),
    delayFn: suspend (Long) -> Unit = { delay(it) },
  ) : this(
    config = config,
    adapter = AxiosAdapter { req -> executor.execute(req.config) },
    authGate = authGate,
    keepaliveTracker = keepaliveTracker,
    delayFn = delayFn,
  )

  override val baseURL: String
    get() = config.baseURL

  val name: String = "axios"

  private val requestInterceptors = mutableListOf<HttpRequestInterceptor>()
  private val responseInterceptors = mutableListOf<HttpResponseInterceptor>()
  private val errorInterceptors = mutableListOf<HttpErrorInterceptor>()
  private val authErrorListeners = mutableListOf<(HttpAuthErrorEvent) -> Unit>()
  private var staticToken: String? = null
  private var tokenResolver: (() -> String?)? = null

  override fun addRequestInterceptor(interceptor: HttpRequestInterceptor): () -> Unit {
    requestInterceptors += interceptor
    return { requestInterceptors.remove(interceptor) }
  }

  override fun addResponseInterceptor(interceptor: HttpResponseInterceptor): () -> Unit {
    responseInterceptors += interceptor
    return { responseInterceptors.remove(interceptor) }
  }

  override fun addErrorInterceptor(interceptor: HttpErrorInterceptor): () -> Unit {
    errorInterceptors += interceptor
    return { errorInterceptors.remove(interceptor) }
  }

  override fun setAuthToken(token: String?) {
    staticToken = token
  }

  override fun getAuthToken(): String? = tokenResolver?.invoke() ?: staticToken

  override fun setAuthTokenResolver(resolver: (() -> String?)?) {
    tokenResolver = resolver
  }

  override fun onAuthError(listener: (HttpAuthErrorEvent) -> Unit): () -> Unit {
    authErrorListeners += listener
    return { authErrorListeners.remove(listener) }
  }

  override suspend fun request(config: HttpRequestConfig): HttpResponse<JsonElement?> {
    // 1. Await auth gate unless caller opted out via skipAuthGate.
    if (!config.skipAuthGate) {
      val gate = authGate
      if (gate != null) {
        gate.awaitAuthGate(config)
      } else {
        awaitAuthGate(config)
      }
    }

    // 2. Deduplicate base-path prefix and merge defaults.
    val resolvedUrl = axiosAppendQueryParams(dedupeBasePathUrl(this.config.baseURL, config.url), config.params)
    val mergedHeaders = axiosMergeHeaders(this.config.defaultHeaders, config.headers)
    val effectiveRetry =
      when {
        config.retry != null -> config.retry
        this.config.retryEnabled -> this.config.retry
        else -> null
      }
    var merged =
      config.copy(
        url = resolvedUrl,
        headers = mergedHeaders,
        timeoutMs = config.timeoutMs ?: this.config.timeoutMs,
        withCredentials = config.withCredentials || this.config.withCredentials,
        retry = effectiveRetry,
      )

    // 3. Resolve live auth token AFTER auth gate and BEFORE request interceptors;
    //    caller/defaultHeaders Authorization always wins over client-owned token.
    val callerProvidedAuth = axiosFindHeader(merged.headers, "Authorization") != null
    if (!callerProvidedAuth) {
      val resolvedToken = getAuthToken()
      if (!resolvedToken.isNullOrBlank()) {
        merged =
          merged.copy(
            headers =
              axiosMergeHeaders(
                merged.headers,
                mapOf("Authorization" to "${this.config.authScheme} $resolvedToken"),
              ),
          )
      }
    }

    // 4. Run request interceptors.
    for (interceptor in requestInterceptors.toList()) {
      merged = interceptor.intercept(merged)
    }

    val sentCredentials =
      merged.withCredentials || axiosFindHeader(merged.headers, "Authorization") != null
    var attempt = 0

    while (true) {
      var releaseKeepalive: (() -> Unit)? = null
      try {
        if (merged.aborted) {
          throw HttpError(
            message = "ERR_CANCELED: Request aborted",
            status = 0,
            config = merged.copy(url = redactUrlCredentials(merged.url), headers = redactHttpHeaders(merged.headers)),
            errorKey = "http.error.aborted",
            aborted = true,
          )
        }

        // 5. Reserve keepalive budget per attempt if requested; release unconditionally in finally.
        val bodyTextForBudget = merged.rawBody ?: merged.data?.toString()
        val keepaliveGranted =
          if (merged.keepalive) {
            val reservation = keepaliveTracker.reserve(keepaliveTracker.requestBodyBytes(bodyTextForBudget))
            releaseKeepalive = reservation
            reservation != null
          } else {
            false
          }
        val selectedAdapter =
          if (keepaliveGranted && this.config.useFetchAdapterForKeepalive) "fetch" else "xhr"
        val adapterReq =
          AxiosAdapterRequest(
            config = merged.copy(keepalive = keepaliveGranted),
            adapter = selectedAdapter,
            keepalive = keepaliveGranted,
            timeoutMs = merged.timeoutMs,
          )

        val timeoutMs = merged.timeoutMs
        val raw =
          if (timeoutMs != null) {
            try {
              withTimeout(timeoutMs) { adapter.send(adapterReq) }
            } catch (timeout: TimeoutCancellationException) {
              throw HttpError(
                message = "Request timed out",
                status = 0,
                config = merged.copy(url = redactUrlCredentials(merged.url), headers = redactHttpHeaders(merged.headers)),
                errorKey = "http.error.timeout",
                aborted = true,
                cause = timeout,
              )
            }
          } else {
            adapter.send(adapterReq)
          }

        val contentType = axiosFindHeader(raw.headers, "Content-Type")?.lowercase().orEmpty()
        val parsedBody = parseAxiosBody(raw, merged.responseType, contentType)
        val response =
          HttpResponse(
            data = parsedBody,
            status = raw.status,
            statusText = raw.statusText,
            headers = raw.headers,
            config = merged,
          )

        if (raw.status !in 200..299) {
          if (raw.status == 401) {
            val event =
              HttpAuthErrorEvent(
                method = merged.method,
                url = redactUrlCredentials(merged.url),
                sentCredentials = sentCredentials,
              )
            authErrorListeners.toList().forEach { it(event) }
          }
          val sanitized = snapshotHttpErrorResponse(response)
          throw HttpError(
            message = serverErrorMessage(HttpError("", raw.status, sanitized)) ?: "HTTP ${raw.status} ${raw.statusText}".trim(),
            status = raw.status,
            response = sanitized,
            config = sanitized.config,
            errorKey = "http.error.status.${raw.status}",
          )
        }

        var finalResponse = response
        for (interceptor in responseInterceptors.toList()) {
          finalResponse = interceptor.intercept(finalResponse)
        }
        return finalResponse
      } catch (t: Throwable) {
        if (t is CancellationException && t !is TimeoutCancellationException) throw t
        val httpError = toAxiosHttpError(t, merged)
        if (effectiveRetry != null && shouldRetryRequest(merged, httpError, attempt, effectiveRetry)) {
          val retryAfter = axiosFindHeader(httpError.response?.headers.orEmpty(), "Retry-After")
          val waitMs = retryDelayMs(attempt, retryAfter, effectiveRetry)
          attempt++
          if (waitMs > 0L) delayFn(waitMs)
          continue
        }
        // Swallow throws from error interceptors so the rest of the chain still runs.
        var processed = httpError
        for (interceptor in errorInterceptors.toList()) {
          try {
            processed = interceptor.intercept(processed)
          } catch (c: CancellationException) {
            throw c
          } catch (_: Throwable) {
            // Intentional: swallow throwing error interceptor and continue chain.
          }
        }
        throw processed
      } finally {
        releaseKeepalive?.invoke()
      }
    }
  }

  private fun toAxiosHttpError(
    error: Throwable,
    merged: HttpRequestConfig,
  ): HttpError {
    if (error is HttpError) return error
    val msg = error.message ?: "Network error"
    val canceled = "ERR_CANCELED" in msg || "aborted" in msg.lowercase() || "canceled" in msg.lowercase()
    return HttpError(
      message = msg,
      status = 0,
      config = merged.copy(url = redactUrlCredentials(merged.url), headers = redactHttpHeaders(merged.headers)),
      errorKey = if (canceled) "http.error.aborted" else "http.error.network",
      aborted = canceled,
      cause = error,
    )
  }

  private fun parseAxiosBody(
    raw: RawHttpResponse,
    type: HttpResponseType,
    contentType: String,
  ): JsonElement? =
    when (type) {
      HttpResponseType.Text -> JsonPrimitive(raw.bodyText)
      HttpResponseType.Blob, HttpResponseType.ArrayBuffer ->
        snapshotHttpErrorBody(null, raw.bodyBytes ?: raw.bodyText.encodeToByteArray(), contentType.ifEmpty { null })
      HttpResponseType.Json -> {
        val text = raw.bodyText.trim()
        if (text.isEmpty()) {
          null
        } else {
          try {
            Json.parseToJsonElement(text)
          } catch (_: Throwable) {
            JsonPrimitive(raw.bodyText)
          }
        }
      }
    }
}

fun createAxiosClient(
  config: AxiosHttpClientConfig = AxiosHttpClientConfig(),
  adapter: AxiosAdapter,
  authGate: AuthGateController? = null,
  keepaliveTracker: KeepaliveTracker = KeepaliveTracker(),
  delayFn: suspend (Long) -> Unit = { delay(it) },
): AxiosHttpClient = AxiosHttpClient(config, adapter, authGate, keepaliveTracker, delayFn)

// ============================================================================
// 22. @molecule/app-i18n-i18next & 23. @molecule/app-i18n-react-i18next
// ============================================================================

fun interface I18nextPlugin {
  fun init(provider: I18nextProvider)
}

data class I18nextDetectionOptions(
  val order: List<String> = listOf("querystring", "navigator"),
  val caches: List<String> = emptyList(),
  val queryLocale: String? = null,
  val navigatorLocale: String? = null,
)

data class I18nextDocumentTarget(
  var lang: String = "",
  var dir: String = "ltr",
)

data class I18nextProviderConfig(
  val defaultLocale: String = "en",
  val fallbackLocale: String = defaultLocale,
  val locales: List<LocaleConfig> = emptyList(),
  val detection: Boolean = true,
  val detectionOptions: I18nextDetectionOptions = I18nextDetectionOptions(),
  val escapeValue: Boolean = false,
  val debug: Boolean = false,
  val plugins: List<I18nextPlugin> = emptyList(),
  val documentTarget: I18nextDocumentTarget? = null,
)

fun localeConfigToResources(
  locales: List<LocaleConfig>,
  defaultNamespace: String = "translation",
): Map<String, Map<String, Map<String, String>>> {
  val out = linkedMapOf<String, Map<String, Map<String, String>>>()
  for (locale in locales) {
    val norm = normalizeLocaleCode(locale.code)
    out[norm] = mapOf(defaultNamespace to flattenTranslations(locale.translations))
  }
  return out
}

private data class PendingI18nextBundle(
  val locale: String,
  val translations: Map<String, Any?>,
  val namespace: String?,
)

private fun i18nextEscapeHtml(input: String): String =
  input
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&#39;")

class I18nextProvider(
  val config: I18nextProviderConfig = I18nextProviderConfig(),
) : I18nProvider {
  val name: String = "i18next"

  private val defaultLocaleCode: String = normalizeLocaleCode(config.defaultLocale)
  private val fallbackLocaleCode: String = normalizeLocaleCode(config.fallbackLocale)
  private var activeLocale: String = defaultLocaleCode
  private val localeConfigs = linkedMapOf<String, LocaleConfig>()
  private val supportedLngsList = mutableListOf<String>()
  private val catalogs = mutableMapOf<String, MutableMap<String, String>>()
  private val loadedLocales = mutableSetOf<String>()
  private val contentLoaders = linkedMapOf<String, suspend (String) -> Map<String, Any?>>()
  private val listeners = mutableListOf<(String) -> Unit>()
  private val pendingBundles = mutableListOf<PendingI18nextBundle>()
  private val appliedPlugins = mutableListOf<I18nextPlugin>()
  private var revision: Long = 0L
  private var initialized: Boolean = false
  private var initExecutions: Int = 0
  private var initDeferred: CompletableDeferred<Unit>? = null

  val isInitialized: Boolean
    get() = initialized

  val initCount: Int
    get() = initExecutions

  val pendingBundleCount: Int
    get() = pendingBundles.size

  val supportedLocales: List<String>
    get() = supportedLngsList.toList()

  val registeredPluginCount: Int
    get() = appliedPlugins.size

  init {
    for (loc in config.locales) {
      registerLocaleInternal(loc, notify = false)
    }
    if (defaultLocaleCode !in localeConfigs) {
      registerLocaleInternal(LocaleConfig(code = defaultLocaleCode, name = defaultLocaleCode), notify = false)
    }
  }

  private fun registerLocaleInternal(
    cfg: LocaleConfig,
    notify: Boolean,
  ) {
    val norm = normalizeLocaleCode(cfg.code)
    val created = norm !in localeConfigs
    localeConfigs[norm] = cfg.copy(code = norm)
    if (norm !in supportedLngsList) {
      supportedLngsList += norm
    }
    val flat = flattenTranslations(cfg.translations)
    val map = catalogs.getOrPut(norm) { linkedMapOf() }
    var textChanged = false
    for ((k, v) in flat) {
      if (map[k] != v) {
        map[k] = v
        textChanged = true
      }
    }
    if (created || textChanged) {
      revision++
      if (notify && initialized && (created || (textChanged && isInActiveFallbackChain(norm)))) {
        notifyListeners()
      }
    }
  }

  private fun activeFallbackChain(): List<String> =
    listOfNotNull(
      activeLocale,
      activeLocale.substringBefore('-').takeIf { it != activeLocale },
      fallbackLocaleCode.takeIf { it != activeLocale },
    ).distinct()

  private fun isInActiveFallbackChain(locale: String): Boolean = locale in activeFallbackChain()

  private fun mirrorToDocument() {
    val target = config.documentTarget ?: return
    target.lang = activeLocale
    target.dir = getDirection()
  }

  private fun detectInitialLocale(): String {
    if (!config.detection) return defaultLocaleCode
    for (source in config.detectionOptions.order) {
      val candidate =
        when (source.lowercase()) {
          "querystring" -> config.detectionOptions.queryLocale
          "navigator" -> config.detectionOptions.navigatorLocale
          else -> null
        }
      if (!candidate.isNullOrBlank()) {
        val norm = normalizeLocaleCode(candidate)
        if (norm in localeConfigs) return norm
        val base = norm.substringBefore('-')
        if (base in localeConfigs) return base
      }
    }
    return defaultLocaleCode
  }

  /**
   * Memoized one-shot initializer: replays pre-init queued bundles, runs configured plugins,
   * detects initial locale, mirrors `lang`/`dir` to document, and notifies listeners once on settle.
   */
  suspend fun initialize() {
    val existing = initDeferred
    if (existing != null) {
      existing.await()
      return
    }
    val deferred = CompletableDeferred<Unit>()
    initDeferred = deferred
    try {
      initExecutions += 1
      for (plugin in config.plugins) {
        plugin.init(this)
        appliedPlugins += plugin
      }
      val detected = detectInitialLocale()
      if (detected in localeConfigs) {
        activeLocale = detected
      }
      // Replay all pre-init queued bundles in registration order.
      val queued = pendingBundles.toList()
      pendingBundles.clear()
      for (bundle in queued) {
        mergeTranslationsInternal(bundle.locale, bundle.translations, bundle.namespace)
      }
      // Load lazy loader & content loaders for initial active locale if configured.
      val activeLoader = localeConfigs[activeLocale]?.loader
      if (activeLoader != null && activeLocale !in loadedLocales) {
        val loaded = activeLoader.invoke()
        loadedLocales += activeLocale
        mergeTranslationsInternal(activeLocale, loaded, namespace = null)
      }
      for ((_, loader) in contentLoaders) {
        val content = loader(activeLocale)
        mergeTranslationsInternal(activeLocale, content, namespace = null)
      }
      initialized = true
      mirrorToDocument()
      revision++
      notifyListeners()
      deferred.complete(Unit)
    } catch (t: Throwable) {
      deferred.completeExceptionally(t)
      throw t
    }
  }

  private fun mergeTranslationsInternal(
    normLocale: String,
    translations: Map<String, Any?>,
    namespace: String?,
  ): Boolean {
    val prefix = namespace?.takeIf { it.isNotBlank() }.orEmpty()
    val flat = flattenTranslations(translations, prefix)
    val map = catalogs.getOrPut(normLocale) { linkedMapOf() }
    var textChanged = false
    for ((k, v) in flat) {
      if (map[k] != v) {
        map[k] = v
        textChanged = true
      }
    }
    return textChanged
  }

  override fun getLocale(): String = activeLocale

  override suspend fun setLocale(locale: String) {
    val norm = normalizeLocaleCode(locale)
    val cfg =
      localeConfigs[norm]
        ?: throw I18nError(
          i18nKey = "i18n.error.unknownLocale",
          fallback = "Locale \"$locale\" not found",
          i18nValues = mapOf("locale" to locale),
        )
    // Await lazy locale loader and all registered content loaders BEFORE switching language.
    val lazyLoader = cfg.loader
    if (norm !in loadedLocales && lazyLoader != null) {
      val loaded = lazyLoader.invoke()
      loadedLocales += norm
      mergeTranslationsInternal(norm, loaded, namespace = null)
    }
    for ((_, loader) in contentLoaders) {
      val content = loader(norm)
      mergeTranslationsInternal(norm, content, namespace = null)
    }
    activeLocale = norm
    mirrorToDocument()
    revision++
    notifyListeners()
  }

  override fun getLocales(): List<LocaleConfig> = localeConfigs.values.toList()

  override fun addLocale(config: LocaleConfig) {
    registerLocaleInternal(config, notify = true)
  }

  override fun removeLocale(code: String) {
    val norm = normalizeLocaleCode(code)
    if (localeConfigs.remove(norm) != null) {
      supportedLngsList.remove(norm)
      catalogs.remove(norm)
      loadedLocales.remove(norm)
      revision++
      if (initialized) {
        notifyListeners()
      }
    }
  }

  override fun addTranslations(
    locale: String,
    translations: Map<String, Any?>,
    namespace: String?,
  ) {
    val norm = normalizeLocaleCode(locale)
    val created = norm !in localeConfigs
    if (created) {
      localeConfigs[norm] = LocaleConfig(code = norm, name = norm)
      if (norm !in supportedLngsList) {
        supportedLngsList += norm
      }
    }
    if (!initialized) {
      // Queue bundles registered pre-init so initialize() replays them in order.
      pendingBundles += PendingI18nextBundle(norm, translations, namespace)
      if (created) revision++
      return
    }
    val textChanged = mergeTranslationsInternal(norm, translations, namespace)
    if (created || textChanged) {
      revision++
      // Notify ONLY on newly registered locale or actual text change in active fallback chain.
      if (created || (textChanged && isInActiveFallbackChain(norm))) {
        notifyListeners()
      }
    }
  }

  private fun lookupRaw(
    key: String,
    namespace: String?,
  ): String? {
    val fullKey = if (!namespace.isNullOrBlank()) "$namespace.$key" else key
    for (loc in activeFallbackChain()) {
      catalogs[loc]?.get(fullKey)?.let { return it }
    }
    return null
  }

  override fun exists(
    key: String,
    namespace: String?,
  ): Boolean = lookupRaw(key, namespace) != null

  override fun t(
    key: String,
    options: TranslateOptions,
  ): String {
    val mergedValues =
      if (options.count != null && "count" !in options.values) {
        options.values + ("count" to options.count)
      } else {
        options.values
      }
    val effectiveValues =
      if (config.escapeValue) {
        mergedValues.mapValues { (_, v) -> i18nextEscapeHtml(v?.toString().orEmpty()) }
      } else {
        mergedValues
      }
    val rawTemplate: String? =
      if (options.count != null) {
        val cat = getPluralForm(options.count, activeLocale)
        val suffix = cat.name.lowercase()
        lookupRaw("${key}_$suffix", options.namespace)
          ?: lookupRaw("${key}_other", options.namespace)
          ?: lookupRaw(key, options.namespace)
          ?: options.pluralDefaults[cat]
          ?: options.pluralDefaults[PluralCategory.Other]
          ?: options.defaultValue
      } else {
        lookupRaw(key, options.namespace) ?: options.defaultValue
      }
    val template = rawTemplate ?: return key
    return interpolateI18n(template, effectiveValues, options.skipInterpolation)
  }

  override fun tRich(
    key: String,
    options: TranslateOptions,
  ): RichTranslationResult {
    if (!exists(key, options.namespace) && options.defaultValue == null) {
      return RichTranslationResult(mode = "portable", nodes = listOf(RichNode.Text(key)))
    }
    val raw =
      if (options.count != null) {
        val cat = getPluralForm(options.count, activeLocale)
        lookupRaw("${key}_${cat.name.lowercase()}", options.namespace)
          ?: lookupRaw("${key}_other", options.namespace)
          ?: lookupRaw(key, options.namespace)
          ?: options.pluralDefaults[cat]
          ?: options.defaultValue
          ?: key
      } else {
        lookupRaw(key, options.namespace) ?: options.defaultValue ?: key
      }
    val parsed = parseRichMessage(raw)
    val mergedValues =
      if (options.count != null && "count" !in options.values) {
        options.values + ("count" to options.count)
      } else {
        options.values
      }
    if (parsed.mode == "legacy-html") {
      val escaped = mergedValues.mapValues { (_, v) -> i18nextEscapeHtml(v?.toString().orEmpty()) }
      return parsed.copy(html = interpolateI18n(raw, escaped, options.skipInterpolation))
    }

    fun interpolateNodes(nodes: List<RichNode>): List<RichNode> =
      nodes.map { node ->
        when (node) {
          is RichNode.Text -> RichNode.Text(interpolateI18n(node.text, mergedValues, options.skipInterpolation))
          is RichNode.Element -> RichNode.Element(node.tag, interpolateNodes(node.children))
        }
      }
    return parsed.copy(nodes = interpolateNodes(parsed.nodes))
  }

  override fun getDirection(): String = localeConfigs[activeLocale]?.direction ?: "ltr"

  override fun onLocaleChange(listener: (String) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun getRevision(): Long = revision

  override fun registerContent(
    module: String,
    loader: suspend (locale: String) -> Map<String, Any?>,
  ) {
    if (module !in contentLoaders) {
      contentLoaders[module] = loader
    }
  }

  override fun formatNumber(
    value: Double,
    decimals: Int?,
  ): String {
    if (!value.isFinite()) return ""
    return formatUtilityNumber(value, activeLocale, decimals)
  }

  override fun formatDate(
    epochMillis: Long?,
    relative: Boolean,
    nowMillis: Long,
  ): String {
    if (epochMillis == null) {
      return t("i18n.invalidDate", TranslateOptions(defaultValue = "Invalid Date"))
    }
    if (relative) {
      val diffSec = (epochMillis - nowMillis) / 1_000.0
      return formatRelativeTime(diffSec)
    }
    return try {
      Instant.fromEpochMilliseconds(epochMillis).toString().substringBefore('T')
    } catch (_: Throwable) {
      t("i18n.invalidDate", TranslateOptions(defaultValue = "Invalid Date"))
    }
  }

  override fun formatRelativeTime(
    value: Double,
    unit: RelativeTimeUnit?,
  ): String {
    if (!value.isFinite()) return ""
    val (amount, resolvedUnit) =
      if (unit != null) {
        value.roundToLong() to unit
      } else {
        val absSec = abs(value)
        when {
          absSec < 60.0 -> value.roundToLong() to RelativeTimeUnit.Second
          absSec < 3_600.0 -> (value / 60.0).roundToLong() to RelativeTimeUnit.Minute
          absSec < 86_400.0 -> (value / 3_600.0).roundToLong() to RelativeTimeUnit.Hour
          absSec < 604_800.0 -> (value / 86_400.0).roundToLong() to RelativeTimeUnit.Day
          absSec < 2_592_000.0 -> (value / 604_800.0).roundToLong() to RelativeTimeUnit.Week
          absSec < 31_536_000.0 -> (value / 2_592_000.0).roundToLong() to RelativeTimeUnit.Month
          else -> (value / 31_536_000.0).roundToLong() to RelativeTimeUnit.Year
        }
      }
    val absAmt = abs(amount)
    val label =
      when (resolvedUnit) {
        RelativeTimeUnit.Second -> if (absAmt == 1L) "second" else "seconds"
        RelativeTimeUnit.Minute -> if (absAmt == 1L) "minute" else "minutes"
        RelativeTimeUnit.Hour -> if (absAmt == 1L) "hour" else "hours"
        RelativeTimeUnit.Day -> if (absAmt == 1L) "day" else "days"
        RelativeTimeUnit.Week -> if (absAmt == 1L) "week" else "weeks"
        RelativeTimeUnit.Month -> if (absAmt == 1L) "month" else "months"
        RelativeTimeUnit.Year -> if (absAmt == 1L) "year" else "years"
      }
    return when {
      amount < 0L -> "$absAmt $label ago"
      amount > 0L -> "in $absAmt $label"
      else -> "now"
    }
  }

  override fun formatList(
    items: List<String>,
    type: ListFormatType,
  ): String {
    if (items.isEmpty()) return ""
    if (items.size == 1) return items.first()
    val connector =
      when (type) {
        ListFormatType.Conjunction -> "and"
        ListFormatType.Disjunction -> "or"
        ListFormatType.Unit -> null
      }
    if (connector == null) return items.joinToString(", ")
    if (items.size == 2) return "${items[0]} $connector ${items[1]}"
    return items.dropLast(1).joinToString(", ") + ", $connector " + items.last()
  }

  private fun notifyListeners() {
    listeners.toList().forEach { it(activeLocale) }
  }
}

fun createI18nextProvider(config: I18nextProviderConfig = I18nextProviderConfig()): I18nextProvider = I18nextProvider(config)

// --- @molecule/app-i18n-react-i18next ---

data class ReactI18nBinding(
  val locale: String,
  val direction: String,
  val revision: Long,
  val t: (key: String, options: TranslateOptions) -> String,
  val setLocale: suspend (String) -> Unit,
  val formatNumber: (value: Double, decimals: Int?) -> String,
  val formatDate: (epochMillis: Long?, relative: Boolean, nowMillis: Long) -> String,
)

class ReactI18nextProvider(
  config: I18nextProviderConfig = I18nextProviderConfig(),
  val useSuspense: Boolean = true,
) : I18nProvider {
  val name: String = "react-i18next"
  var reactPluginInitialized: Boolean = false
    private set

  private val initReactPlugin =
    I18nextPlugin {
      reactPluginInitialized = true
    }

  val i18next: I18nextProvider =
    I18nextProvider(
      config.copy(plugins = config.plugins + initReactPlugin),
    )

  suspend fun initialize() = i18next.initialize()

  fun useI18n(): ReactI18nBinding =
    ReactI18nBinding(
      locale = i18next.getLocale(),
      direction = i18next.getDirection(),
      revision = i18next.getRevision(),
      t = { key, opts -> i18next.t(key, opts) },
      setLocale = { loc -> i18next.setLocale(loc) },
      formatNumber = { value, decimals ->
        if (!value.isFinite()) "" else i18next.formatNumber(value, decimals)
      },
      formatDate = { epochMillis, relative, nowMillis ->
        i18next.formatDate(epochMillis, relative, nowMillis)
      },
    )

  fun trans(
    key: String,
    options: TranslateOptions = TranslateOptions(),
  ): RichTranslationResult = i18next.tRich(key, options)

  override fun getLocale(): String = i18next.getLocale()

  override suspend fun setLocale(locale: String) = i18next.setLocale(locale)

  override fun getLocales(): List<LocaleConfig> = i18next.getLocales()

  override fun addLocale(config: LocaleConfig) = i18next.addLocale(config)

  override fun removeLocale(code: String) = i18next.removeLocale(code)

  override fun addTranslations(
    locale: String,
    translations: Map<String, Any?>,
    namespace: String?,
  ) = i18next.addTranslations(locale, translations, namespace)

  override fun exists(
    key: String,
    namespace: String?,
  ): Boolean = i18next.exists(key, namespace)

  override fun t(
    key: String,
    options: TranslateOptions,
  ): String = i18next.t(key, options)

  override fun tRich(
    key: String,
    options: TranslateOptions,
  ): RichTranslationResult = i18next.tRich(key, options)

  override fun getDirection(): String = i18next.getDirection()

  override fun onLocaleChange(listener: (String) -> Unit): () -> Unit = i18next.onLocaleChange(listener)

  override fun getRevision(): Long = i18next.getRevision()

  override fun registerContent(
    module: String,
    loader: suspend (locale: String) -> Map<String, Any?>,
  ) = i18next.registerContent(module, loader)

  override fun formatNumber(
    value: Double,
    decimals: Int?,
  ): String = i18next.formatNumber(value, decimals)

  override fun formatDate(
    epochMillis: Long?,
    relative: Boolean,
    nowMillis: Long,
  ): String = i18next.formatDate(epochMillis, relative, nowMillis)

  override fun formatRelativeTime(
    value: Double,
    unit: RelativeTimeUnit?,
  ): String = i18next.formatRelativeTime(value, unit)

  override fun formatList(
    items: List<String>,
    type: ListFormatType,
  ): String = i18next.formatList(items, type)
}

fun createReactI18nextProvider(
  config: I18nextProviderConfig = I18nextProviderConfig(),
  useSuspense: Boolean = true,
): ReactI18nextProvider = ReactI18nextProvider(config, useSuspense)

// ============================================================================
// 24. @molecule/app-keyboard-shortcuts-hotkeys
// ============================================================================

data class HotkeysConfig(
  val defaultScope: String = "all",
  val enabled: Boolean = true,
)

/** Platform-neutral keyboard input snapshot for dispatching hotkeys and printable punctuation. */
data class HotkeysKeyInput(
  val key: ComposeKey? = null,
  val charKey: String? = null,
  val ctrl: Boolean = false,
  val alt: Boolean = false,
  val shift: Boolean = false,
  val meta: Boolean = false,
  val isKeyUp: Boolean = false,
  val targetTag: String? = null,
  val contentEditable: Boolean = false,
)

data class HotkeysTextShortcut(
  val combo: String,
  val description: String? = null,
  val scope: String? = null,
  val preventDefault: Boolean = true,
  val enabled: Boolean = true,
  val handler: (HotkeysKeyInput) -> Unit,
)

data class HotkeysDispatchResult(
  val handled: Boolean,
  val preventDefault: Boolean,
  val bypassedHotkeysJs: Boolean = false,
)

/**
 * Returns true for single printable punctuation keys (e.g. `?`, `#`, `/`) which must
 * bypass physical keycode matching and listen directly on `keydown` `event.key`.
 */
fun isSinglePrintablePunctuation(combo: String): Boolean {
  val trimmed = combo.trim()
  if (trimmed.length != 1) return false
  val ch = trimmed[0]
  return !ch.isLetterOrDigit() && !ch.isWhitespace()
}

fun isEditableHotkeyTarget(
  targetTag: String?,
  contentEditable: Boolean = false,
): Boolean {
  if (contentEditable) return true
  val tag = targetTag?.uppercase() ?: return false
  return tag == "INPUT" || tag == "TEXTAREA" || tag == "SELECT"
}

private fun normalizeHotkeyCombo(combo: String): String {
  if (isSinglePrintablePunctuation(combo)) return combo.trim()
  val parts =
    combo
      .split('+')
      .map { it.trim().lowercase() }
      .filter { it.isNotEmpty() }
  if (parts.isEmpty()) return ""
  val modifiers = linkedSetOf<String>()
  var mainKey = ""
  for (part in parts) {
    when (part) {
      "ctrl", "control" -> modifiers += "ctrl"
      "alt", "option" -> modifiers += "alt"
      "shift" -> modifiers += "shift"
      "meta", "cmd", "command", "super" -> modifiers += "meta"
      else -> mainKey = part
    }
  }
  val orderedMods = listOf("ctrl", "alt", "shift", "meta").filter { it in modifiers }
  return if (mainKey.isEmpty()) orderedMods.joinToString("+") else (orderedMods + mainKey).joinToString("+")
}

private fun keyInputToCombo(input: HotkeysKeyInput): String? {
  val rawKey =
    input.charKey
      ?.trim()
      ?.lowercase()
      ?.takeIf { it.isNotEmpty() } ?: return null
  val orderedMods =
    buildList {
      if (input.ctrl) add("ctrl")
      if (input.alt) add("alt")
      if (input.shift) add("shift")
      if (input.meta) add("meta")
    }
  return (orderedMods + rawKey).joinToString("+")
}

class HotkeysShortcutsProvider(
  val config: HotkeysConfig = HotkeysConfig(),
) : KeyboardShortcutsProvider {
  override val name: String = "hotkeys"

  private class ChordBinding(
    val shortcut: Shortcut,
    val resolvedScope: String,
  )

  private class TextBinding(
    val shortcut: HotkeysTextShortcut,
    val normalizedCombo: String,
    val resolvedScope: String,
    val isPunctuation: Boolean,
  )

  private val chordStacks = linkedMapOf<ShortcutChord, MutableList<ChordBinding>>()
  private val chordActionHandlers = mutableMapOf<ChordBinding, () -> Unit>()
  private val textStacks = linkedMapOf<String, MutableList<TextBinding>>()
  private val pressed = mutableSetOf<ComposeKey>()
  private var globalEnabled: Boolean = config.enabled
  private var currentScope: String = config.defaultScope

  fun getScope(): String = currentScope

  fun setScope(scope: String) {
    currentScope = scope
  }

  fun isEnabled(): Boolean = globalEnabled

  override fun register(shortcut: Shortcut): () -> Unit {
    val effectiveScope = shortcut.scope.ifBlank { config.defaultScope }
    val binding = ChordBinding(shortcut, effectiveScope)
    val stack = chordStacks.getOrPut(shortcut.keys) { mutableListOf() }
    stack += binding
    return {
      if (stack.remove(binding) && stack.isEmpty() && chordStacks[shortcut.keys] === stack) {
        chordStacks.remove(shortcut.keys)
      }
      chordActionHandlers.remove(binding)
    }
  }

  /** Registers a Compose [ShortcutChord] with a platform-neutral action (testable in commonTest). */
  fun registerChordAction(
    keys: ShortcutChord,
    description: String? = null,
    scope: String = config.defaultScope,
    preventDefault: Boolean = true,
    action: () -> Unit,
  ): () -> Unit {
    val effectiveScope = scope.ifBlank { config.defaultScope }
    val shortcut =
      Shortcut(
        keys = keys,
        description = description,
        scope = effectiveScope,
        preventDefault = preventDefault,
        handler = { action() },
      )
    val binding = ChordBinding(shortcut, effectiveScope)
    chordActionHandlers[binding] = action
    val stack = chordStacks.getOrPut(keys) { mutableListOf() }
    stack += binding
    return {
      if (stack.remove(binding) && stack.isEmpty() && chordStacks[keys] === stack) {
        chordStacks.remove(keys)
      }
      chordActionHandlers.remove(binding)
    }
  }

  override fun registerMany(shortcuts: List<Shortcut>): () -> Unit {
    val cleanups = shortcuts.map { register(it) }
    // Unbind in reverse registration order so LIFO shadow stacks restore cleanly.
    return { cleanups.asReversed().forEach { it() } }
  }

  override fun unregister(keys: ShortcutChord) {
    val removed = chordStacks.remove(keys)
    removed?.forEach { chordActionHandlers.remove(it) }
  }

  override fun unregisterAll() {
    chordStacks.clear()
    chordActionHandlers.clear()
    textStacks.clear()
  }

  override fun getAll(): List<RegisteredShortcut> =
    chordStacks.values.map { stack ->
      val top = stack.last()
      RegisteredShortcut(
        keys = top.shortcut.keys,
        description = top.shortcut.description,
        scope = top.resolvedScope,
        enabled = globalEnabled,
      )
    }

  override fun isPressed(key: ComposeKey): Boolean = key in pressed

  override fun enable() {
    globalEnabled = true
  }

  override fun disable() {
    globalEnabled = false
  }

  override fun releaseKeys() {
    pressed.clear()
  }

  private fun scopeMatches(
    bindingScope: String,
    activeScope: String,
  ): Boolean = bindingScope == "all" || bindingScope == activeScope

  override fun dispatch(
    event: KeyEvent,
    scope: String,
    editable: Boolean,
  ): Boolean {
    when (event.type) {
      KeyEventType.KeyUp -> {
        pressed.remove(event.key)
        return false
      }
      KeyEventType.KeyDown -> pressed.add(event.key)
      else -> return false
    }
    if (!globalEnabled || editable) return false
    val chord =
      ShortcutChord(
        key = event.key,
        ctrl = event.isCtrlPressed,
        alt = event.isAltPressed,
        shift = event.isShiftPressed,
        meta = event.isMetaPressed,
      )
    val top = chordStacks[chord]?.lastOrNull() ?: return false
    if (!scopeMatches(top.resolvedScope, scope)) return false
    top.shortcut.handler(event)
    return top.shortcut.preventDefault
  }

  /** Dispatches a [ShortcutChord] registered via [registerChordAction] without requiring a platform [KeyEvent]. */
  fun dispatchChord(
    chord: ShortcutChord,
    scope: String = currentScope,
    editable: Boolean = false,
    isKeyUp: Boolean = false,
  ): HotkeysDispatchResult {
    if (isKeyUp) {
      pressed.remove(chord.key)
      return HotkeysDispatchResult(handled = false, preventDefault = false)
    }
    pressed.add(chord.key)
    if (!globalEnabled || editable) {
      return HotkeysDispatchResult(handled = false, preventDefault = false)
    }
    val top = chordStacks[chord]?.lastOrNull() ?: return HotkeysDispatchResult(handled = false, preventDefault = false)
    if (!scopeMatches(top.resolvedScope, scope)) {
      return HotkeysDispatchResult(handled = false, preventDefault = false)
    }
    val action = chordActionHandlers[top] ?: return HotkeysDispatchResult(handled = false, preventDefault = false)
    action()
    return HotkeysDispatchResult(handled = true, preventDefault = top.shortcut.preventDefault)
  }

  /** Registers a string combo or single printable punctuation key (`?`, `#`, `/`) with LIFO stacking. */
  fun registerText(shortcut: HotkeysTextShortcut): () -> Unit {
    val isPunct = isSinglePrintablePunctuation(shortcut.combo)
    val norm = normalizeHotkeyCombo(shortcut.combo)
    require(norm.isNotEmpty()) { "Shortcut combo must not be blank" }
    val resolvedScope = shortcut.scope?.ifBlank { null } ?: config.defaultScope
    val binding = TextBinding(shortcut, norm, resolvedScope, isPunct)
    val stack = textStacks.getOrPut(norm) { mutableListOf() }
    stack += binding
    return {
      if (stack.remove(binding) && stack.isEmpty() && textStacks[norm] === stack) {
        textStacks.remove(norm)
      }
    }
  }

  fun registerManyText(shortcuts: List<HotkeysTextShortcut>): () -> Unit {
    val cleanups = shortcuts.map { registerText(it) }
    return { cleanups.asReversed().forEach { it() } }
  }

  fun unregisterText(combo: String) {
    textStacks.remove(normalizeHotkeyCombo(combo))
  }

  /** Returns the active top-of-stack text shortcuts with effective `enabled = top.enabled && globalEnabled`. */
  fun getAllTextShortcuts(): List<HotkeysTextShortcut> =
    textStacks.values.map { stack ->
      val top = stack.last()
      top.shortcut.copy(
        scope = top.resolvedScope,
        enabled = top.shortcut.enabled && globalEnabled,
      )
    }

  /**
   * Dispatches a platform-neutral [HotkeysKeyInput]:
   * - Single printable punctuation keys (`?`, `#`, `/`, etc.) bypass physical keycode matching
   *   and match directly on `charKey` when `ctrl`, `alt`, and `meta` are not pressed.
   * - Editable targets (`INPUT`, `TEXTAREA`, `SELECT`, `contentEditable`) are excluded.
   * - Respects LIFO stack shadowing, scope filtering, `enabled`, and `preventDefault`.
   */
  fun dispatchKeyInput(
    input: HotkeysKeyInput,
    scope: String = currentScope,
  ): HotkeysDispatchResult {
    val key = input.key
    if (input.isKeyUp) {
      if (key != null) pressed.remove(key)
      return HotkeysDispatchResult(handled = false, preventDefault = false)
    }
    if (key != null) pressed.add(key)

    if (!globalEnabled) {
      return HotkeysDispatchResult(handled = false, preventDefault = false)
    }
    if (isEditableHotkeyTarget(input.targetTag, input.contentEditable)) {
      return HotkeysDispatchResult(handled = false, preventDefault = false)
    }

    // 1. Single printable punctuation bypass (ignores Ctrl/Alt/Meta).
    val rawChar = input.charKey
    if (rawChar != null && isSinglePrintablePunctuation(rawChar)) {
      if (input.ctrl || input.alt || input.meta) {
        return HotkeysDispatchResult(handled = false, preventDefault = false)
      }
      val punctBinding = textStacks[rawChar.trim()]?.lastOrNull()
      if (punctBinding != null &&
        punctBinding.isPunctuation &&
        punctBinding.shortcut.enabled &&
        scopeMatches(punctBinding.resolvedScope, scope)
      ) {
        punctBinding.shortcut.handler(input)
        return HotkeysDispatchResult(
          handled = true,
          preventDefault = punctBinding.shortcut.preventDefault,
          bypassedHotkeysJs = true,
        )
      }
      return HotkeysDispatchResult(handled = false, preventDefault = false)
    }

    // 2. Standard normalized text combo LIFO lookup.
    val combo = keyInputToCombo(input)
    if (combo != null) {
      val binding = textStacks[combo]?.lastOrNull()
      if (binding != null &&
        binding.shortcut.enabled &&
        scopeMatches(binding.resolvedScope, scope)
      ) {
        binding.shortcut.handler(input)
        return HotkeysDispatchResult(
          handled = true,
          preventDefault = binding.shortcut.preventDefault,
          bypassedHotkeysJs = false,
        )
      }
    }

    // 3. Fallback to ComposeKey chord action stack if key provided.
    if (key != null) {
      val chord = ShortcutChord(key, input.ctrl, input.alt, input.shift, input.meta)
      val top = chordStacks[chord]?.lastOrNull()
      if (top != null && scopeMatches(top.resolvedScope, scope)) {
        val action = chordActionHandlers[top]
        if (action != null) {
          action()
          return HotkeysDispatchResult(handled = true, preventDefault = top.shortcut.preventDefault)
        }
      }
    }
    return HotkeysDispatchResult(handled = false, preventDefault = false)
  }
}

fun createHotkeysProvider(config: HotkeysConfig = HotkeysConfig()): HotkeysShortcutsProvider = HotkeysShortcutsProvider(config)
