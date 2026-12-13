package dev.molecule
import kotlin.io.encoding.Base64
import kotlin.math.floor

enum class FileDirectory { Documents, Data, Cache, External, Library, Temp }

enum class FileEncoding { Utf8, Ascii, Base64 }

data class FileLocation(
  val path: String,
  val directory: FileDirectory = FileDirectory.Data,
)

data class FileInfo(
  val name: String,
  val location: FileLocation,
  val uri: String,
  val size: Long,
  val createdAt: Long?,
  val modifiedAt: Long?,
  val isDirectory: Boolean,
  val isFile: Boolean,
  val mimeType: String?,
)

data class FilesystemCapabilities(
  val directories: Set<FileDirectory>,
  val hasPicker: Boolean,
  val maxFileSize: Long? = null,
) {
  val supported get() = directories.isNotEmpty()
  val hasExternalStorage get() = FileDirectory.External in directories
}

fun formatFileSize(bytes: Double): String {
  if (!bytes.isFinite() || bytes <= 0.0) return "0 B"
  val units = listOf("B", "KB", "MB", "GB", "TB")
  var size = bytes
  var i = 0
  while (size >= 1024 && i < units.lastIndex) {
    size /= 1024
    i++
  }
  if (i == 0) return "${floor(size + 0.5).toInt()} B"
  val tenths = floor(size * 10 + 0.5).toLong()
  return "${tenths / 10}.${tenths % 10} ${units[i]}"
}

fun fileExtension(path: String) = path.substringAfterLast('.', "").lowercase()

fun fileBasename(path: String): String {
  val name = path.substringAfterLast('/')
  val dot = name.lastIndexOf('.')
  return if (dot > 0) name.substring(0, dot) else name
}

fun fileDirname(path: String) = path.substringBeforeLast('/', "").ifEmpty { "/" }

fun joinPath(vararg segments: String) =
  segments
    .joinToString("/")
    .replace(Regex("/+"), "/")
    .trimEnd('/')
    .ifEmpty { "/" }

fun fileMimeType(path: String) =
  when (fileExtension(path)) {
    "ppt" -> "application/vnd.ms-powerpoint"
    "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    "html" -> "text/html"
    "css" -> "text/css"
    "js" -> "application/javascript"
    "ts" -> "text/typescript"
    "wav" -> "audio/wav"
    "ogg" -> "audio/ogg"
    "webm" -> "video/webm"
    "tar" -> "application/x-tar"
    "gz" -> "application/gzip"
    "" -> "application/octet-stream"
    else -> mimeType(path)
  }

val filesystemKey = Key<FilesystemProvider>("filesystem")

interface FilesystemProvider {
  val capabilities: FilesystemCapabilities

  suspend fun readFileAsBlob(file: FileLocation): ByteArray

  suspend fun writeFileFromBlob(
    file: FileLocation,
    bytes: ByteArray,
    recursive: Boolean = false,
    append: Boolean = false,
  )

  suspend fun readFile(
    file: FileLocation,
    encoding: FileEncoding = FileEncoding.Utf8,
  ): String {
    val bytes = readFileAsBlob(file)
    return when (encoding) {
      FileEncoding.Utf8 -> bytes.decodeToString(throwOnInvalidSequence = true)
      FileEncoding.Ascii -> {
        require(bytes.all { it >= 0 })
        bytes.decodeToString()
      }
      FileEncoding.Base64 -> Base64.encode(bytes)
    }
  }

  suspend fun writeFile(
    file: FileLocation,
    value: String,
    encoding: FileEncoding = FileEncoding.Utf8,
    recursive: Boolean = false,
    append: Boolean = false,
  ) {
    val bytes =
      when (encoding) {
        FileEncoding.Utf8 -> value.encodeToByteArray()
        FileEncoding.Ascii -> {
          require(value.all { it.code <= 127 })
          value.encodeToByteArray()
        }
        FileEncoding.Base64 -> Base64.decode(value)
      }
    writeFileFromBlob(file, bytes, recursive, append)
  }

  suspend fun appendFile(
    file: FileLocation,
    value: String,
    encoding: FileEncoding = FileEncoding.Utf8,
    recursive: Boolean = false,
  ) = writeFile(file, value, encoding, recursive = recursive, append = true)

  suspend fun deleteFile(file: FileLocation)

  suspend fun mkdir(
    file: FileLocation,
    recursive: Boolean = false,
  )

  suspend fun rmdir(
    file: FileLocation,
    recursive: Boolean = false,
  )

  suspend fun readdir(
    file: FileLocation,
    includeHidden: Boolean = false,
  ): List<FileInfo>

  suspend fun stat(file: FileLocation): FileInfo

  suspend fun exists(file: FileLocation): Boolean

  suspend fun copy(
    from: FileLocation,
    to: FileLocation,
    overwrite: Boolean = false,
  )

  suspend fun move(
    from: FileLocation,
    to: FileLocation,
    overwrite: Boolean = false,
  )

  suspend fun getUri(file: FileLocation) = stat(file).uri

  suspend fun availableSpace(directory: FileDirectory = FileDirectory.Data): Long
}
