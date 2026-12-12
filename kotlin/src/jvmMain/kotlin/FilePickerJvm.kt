package dev.molecule

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.nio.file.Files
import java.nio.file.Path
import javax.swing.JFileChooser
import javax.swing.SwingUtilities
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal fun localFile(path: Path): PickedFile {
  val size = Files.size(path)
  return PickedFile(path.fileName.toString(), size, Files.probeContentType(path).orEmpty()) {
    withContext(Dispatchers.IO) {
      require(size in 0 until Int.MAX_VALUE.toLong())
      Files.newInputStream(path).use { it.readNBytes(size.toInt() + 1) }
    }
  }
}

object DesktopPicker : FilePickerProvider {
  override suspend fun pickFiles(options: FilePickerOptions): List<PickedFile> {
    val paths =
      suspendCancellableCoroutine<List<Path>> { callback ->
        SwingUtilities.invokeLater {
          if (callback.isActive) {
            try {
              val chooser = JFileChooser()
              chooser.isMultiSelectionEnabled = options.multiple
              callback.invokeOnCancellation { SwingUtilities.invokeLater { chooser.cancelSelection() } }
              val selected =
                when {
                  chooser.showOpenDialog(null) != JFileChooser.APPROVE_OPTION -> emptyList()
                  options.multiple -> chooser.selectedFiles.map { it.toPath() }
                  else -> listOf(chooser.selectedFile.toPath())
                }
              callback.resume(selected)
            } catch (failure: Exception) {
              callback.resumeWithException(failure)
            }
          }
        }
      }
    return withContext(Dispatchers.IO) { options.select(paths.map(::localFile)) }
  }
}
