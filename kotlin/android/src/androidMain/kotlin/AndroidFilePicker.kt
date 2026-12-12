package dev.molecule

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class AndroidFilePicker(
  activity: ComponentActivity,
) : FilePickerProvider {
  private val resolver = activity.applicationContext.contentResolver
  private var waiting: CompletableDeferred<List<Uri>>? = null
  private val multiple = activity.registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { finish(it) }
  private val single = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { finish(listOfNotNull(it)) }

  private fun finish(result: List<Uri>) {
    val current = waiting
    waiting = null
    current?.complete(result)
  }

  override suspend fun pickFiles(options: FilePickerOptions): List<PickedFile> =
    withContext(Dispatchers.Main.immediate) {
      check(waiting == null)
      val result = CompletableDeferred<List<Uri>>()
      waiting = result
      val types =
        options.accept
          .split(',')
          .map(String::trim)
          .filter { it.isNotEmpty() }
      val mime = if (types.isNotEmpty() && types.all { '/' in it }) types.toTypedArray() else arrayOf("*/*")
      val files =
        try {
          if (options.multiple) multiple.launch(mime) else single.launch(mime)
          result.await()
        } finally {
          if (waiting === result) waiting = null
        }
      withContext(Dispatchers.IO) { options.select(files.mapNotNull { resolver.pickedFile(it) }) }
    }
}

private fun ContentResolver.pickedFile(uri: Uri): PickedFile? {
  if (uri.scheme != ContentResolver.SCHEME_CONTENT) return null
  val columns = arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
  return query(uri, columns, null, null, null)?.use { cursor ->
    if (!cursor.moveToFirst() || cursor.isNull(0) || cursor.isNull(1)) return@use null
    val size = cursor.getLong(1)
    PickedFile(cursor.getString(0), size, getType(uri).orEmpty()) {
      withContext(Dispatchers.IO) {
        require(size in 0 until Int.MAX_VALUE.toLong())
        requireNotNull(openInputStream(uri)).use { stream ->
          val buffer = ByteArray(size.toInt())
          var written = 0
          while (written < buffer.size) {
            val count = stream.read(buffer, written, buffer.size - written)
            require(count > 0)
            written += count
          }
          require(stream.read() == -1)
          buffer
        }
      }
    }
  }
}
