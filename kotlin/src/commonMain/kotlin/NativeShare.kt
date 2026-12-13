package dev.molecule
import io.ktor.http.Url
import kotlinx.coroutines.CancellationException

private val mimeTypes =
  mapOf(
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "png" to "image/png",
    "gif" to "image/gif",
    "webp" to "image/webp",
    "svg" to "image/svg+xml",
    "pdf" to "application/pdf",
    "doc" to "application/msword",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls" to "application/vnd.ms-excel",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "txt" to "text/plain",
    "csv" to "text/csv",
    "json" to "application/json",
    "xml" to "application/xml",
    "mp3" to "audio/mpeg",
    "mp4" to "video/mp4",
    "mov" to "video/quicktime",
    "zip" to "application/zip",
  )

fun mimeType(filename: String) = mimeTypes[filename.substringAfterLast('.').lowercase()] ?: "application/octet-stream"

data class ShareOptions(
  val title: String? = null,
  val text: String? = null,
  val url: String? = null,
  val dialogTitle: String? = null,
  val files: List<PickedFile> = emptyList(),
)

data class ShareResult(
  val completed: Boolean,
  val activityType: String? = null,
  val error: String? = null,
)

data class ShareCapabilities(
  val supported: Boolean,
  val fileSharing: Boolean,
  val multipleFiles: Boolean,
  val supportedMimeTypes: Set<String>? = null,
)

data class ShareAttachment(
  val name: String,
  val type: String,
  val bytes: ByteArray,
)

interface ShareProvider {
  val capabilities: ShareCapabilities

  fun canShare(): Boolean = capabilities.supported

  fun canShareContent(options: ShareOptions): Boolean

  suspend fun share(options: ShareOptions): ShareResult

  suspend fun shareText(
    text: String,
    title: String? = null,
  ) = share(ShareOptions(title, text))

  suspend fun shareUrl(
    url: String,
    title: String? = null,
  ) = share(ShareOptions(title, url = url))

  suspend fun shareFiles(
    files: List<PickedFile>,
    options: ShareOptions = ShareOptions(),
  ) = share(options.copy(files = files))
}

val shareKey = Key<ShareProvider>("share")

fun Registry.canShare(): Boolean = get(shareKey)?.canShare() == true

fun Registry.canShareContent(options: ShareOptions): Boolean = get(shareKey)?.canShareContent(options) == true

suspend fun FilesystemProvider.shareFile(
  location: FileLocation,
  name: String? = null,
  mimeType: String? = null,
): PickedFile {
  val info = stat(location)
  val fileName = name ?: info.name
  return PickedFile(
    name = fileName,
    size = info.size,
    type = mimeType ?: info.mimeType ?: fileMimeType(fileName),
    read = { readFileAsBlob(location) },
  )
}

class NativeShare(
  override val capabilities: ShareCapabilities,
  private val maxBytes: Int = 32 * 1024 * 1024,
  private val accepts: (ShareOptions) -> Boolean = { true },
  private val present: suspend (ShareOptions, List<ShareAttachment>) -> ShareResult,
) : ShareProvider {
  override fun canShareContent(options: ShareOptions): Boolean {
    if (!capabilities.supported)return false
    if (options.files.isEmpty() && options.text.isNullOrBlank() && options.url.isNullOrBlank() && options.title.isNullOrBlank())return false
    if (options.url != null) {
      val parsed = runCatching { Url(options.url) }.getOrNull() ?: return false
      if (parsed.protocol.name !in
        listOf(
          "https",
          "http",
        ) || parsed.host.isBlank() || parsed.user != null || parsed.password != null
      ) {
        return false
      }
    }
    if (options.files.isNotEmpty() && !capabilities.fileSharing)return false
    if (options.files.size > 1 && !capabilities.multipleFiles)return false
    var remaining = maxBytes.toLong()
    for (file in options.files) {
      if (file.name.isBlank() || file.name in listOf(".", "..") ||
        file.name.any { it.isISOControl() || it == '/' || it == '\\' }
      ) {
        return false
      }
      if (file.size !in 0..remaining)return false
      remaining -= file.size
      val type = file.type.ifBlank { mimeType(file.name) }
      if (capabilities.supportedMimeTypes?.contains(type) == false)return false
    }
    return accepts(options)
  }

  override suspend fun share(options: ShareOptions): ShareResult {
    val snapshot = options.copy(files = options.files.toList())
    return try {
      if (!canShareContent(snapshot))return ShareResult(false, error = "share.unsupported")
      val attachments = snapshot.files.map { ShareAttachment(it.name, it.type.ifBlank { mimeType(it.name) }, it.bytes(maxBytes)) }
      present(snapshot, attachments)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      ShareResult(false, error = "share.failed")
    }
  }
}
