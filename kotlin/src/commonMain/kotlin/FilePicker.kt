package dev.molecule

import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import io.ktor.http.ContentType
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

data class PickedFile(
  val name: String,
  val size: Long,
  val type: String,
  val read: suspend () -> ByteArray,
) {
  suspend fun bytes(maxBytes: Int): ByteArray {
    require(size in 0..maxBytes.toLong())
    val data = read()
    require(data.size.toLong() == size)
    return data
  }
}

data class FilePickerOptions(
  val accept: String = "*",
  val multiple: Boolean = false,
  val includeRejected: Boolean = false,
  val maxSize: Long = Long.MAX_VALUE,
) {
  fun accepts(file: PickedFile): Boolean {
    if (file.size !in 0..maxSize) return false
    return accept.isBlank() ||
      accept.split(',').any { value ->
        val part = value.trim().lowercase()
        when {
          part == "*" || part == "*/*" -> true
          part.startsWith('.') -> file.name.endsWith(part, true)
          part.endsWith("/*") -> file.type.startsWith(part.dropLast(1), true)
          else -> part.isNotBlank() && part.equals(file.type, true)
        }
      }
  }

  fun select(files: List<PickedFile>): List<PickedFile> {
    val selected = if (includeRejected) files else files.filter(::accepts)
    return if (multiple) selected else selected.take(1)
  }
}

fun interface FilePickerProvider {
  suspend fun pickFiles(options: FilePickerOptions): List<PickedFile>
}

val filePickerKey = Key<FilePickerProvider>("file-picker")

@Composable
fun MoleculeFileUpload(
  picker: FilePickerProvider,
  client: UploadClient,
  endpoint: String,
  onUploaded: (PickedFile) -> Unit,
  onFailure: (Exception) -> Unit,
) {
  val scope = rememberCoroutineScope()
  var busy by remember { mutableStateOf(false) }
  var progress by remember { mutableStateOf(0) }
  val options = FilePickerOptions(accept = client.accepted.joinToString(","), maxSize = client.maxBytes.toLong(), includeRejected = true)
  if (busy) {
    Text(t("fileUpload.uploading", "Uploading") + " $progress%")
  } else {
    MoleculeButton(t("fileUpload.selectFile", "Select file")) {
      if (!busy) {
        busy = true
        progress = 0
        scope.launch {
          try {
            val file = picker.pickFiles(options).firstOrNull() ?: return@launch
            require(options.accepts(file))
            client.upload(endpoint, file.name, ContentType.parse(file.type), file.bytes(client.maxBytes)) { sent, total ->
              if (total != null && total > 0) progress = (100L * sent / total).coerceIn(0, 100).toInt()
            }
            onUploaded(file)
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (failure: Exception) {
            onFailure(failure)
          } finally {
            busy = false
          }
        }
      }
    }
  }
}
