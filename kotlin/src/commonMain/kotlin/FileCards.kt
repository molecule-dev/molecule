@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlin.math.roundToLong
import kotlin.time.Clock
import kotlin.time.Instant

enum class FileKind(
  val icon: String,
) {
  Image(
    "image",
  ),
  Video("movie"),
  Audio("audio_file"),
  Document("description"),
  Archive("archive"),
  Code("code"),
  Folder("folder"),
  Other("draft"),
}

data class FileSummary(
  val id: String,
  val name: String,
  val size: Long,
  val kind: FileKind,
  val modifiedAt: Instant? = null,
  val thumbnail: ContentSlot? = null,
)

data class FileSize(
  val n: String,
  val unit: String,
)

fun fileSize(value: Double): FileSize {
  if (!value.isFinite() || value < 0) return FileSize("0", "B")
  val units = listOf("B", "KB", "MB", "GB", "TB", "PB")
  var n = value
  var index = 0
  while (n >= 1024 && index < units.lastIndex) {
    n /= 1024
    index++
  }
  val display = if (index == 0 || n >= 100) n.roundToLong().toString() else ((n * 10).roundToLong() / 10.0).toString().removeSuffix(".0")
  return FileSize(display, units[index])
}

internal fun fileAge(
  strings: Strings,
  at: Instant,
  now: Instant,
): String {
  val minutes = (now - at).inWholeMinutes
  if (minutes < 1) return strings.t("file-card.modified.just-now", "just now")
  val (key, n, unit) =
    when {
      minutes < 60 -> Triple("minute", minutes, "min")
      minutes < 1440 -> Triple("hour", minutes / 60, "hr")
      minutes < 10080 -> Triple("day", minutes / 1440, "days")
      minutes < 43200 -> Triple("week", minutes / 10080, "wk")
      minutes < 525600 -> Triple("month", minutes / 43200, "mo")
      else -> return at.toString().substringBefore('T')
    }
  val plural = if (n == 1L) "one" else "other"
  return strings.t(
    "file-card.modified.$key-$plural",
    if (key == "day" && n == 1L) "yesterday" else "{{n}} $unit ago",
    mapOf("n" to n.toString()),
  )
}

@Composable
fun MoleculeFileIcon(
  kind: FileKind,
  label: String? = null,
) {
  val set by produceState<GlyphSet?>(null) { value = SymbolFace.Material.load() }
  val text =
    label ?: when (kind) {
      FileKind.Image -> t("file-card.kind.image", "Image file")
      FileKind.Video -> t("file-card.kind.video", "Video file")
      FileKind.Audio -> t("file-card.kind.audio", "Audio file")
      FileKind.Document -> t("file-card.kind.document", "Document")
      FileKind.Archive -> t("file-card.kind.archive", "Archive")
      FileKind.Code -> t("file-card.kind.code", "Code file")
      FileKind.Folder -> t("file-card.kind.folder", "Folder")
      FileKind.Other -> t("file-card.kind.other", "File")
    }
  set?.let { MoleculeGlyph(it, kind.icon, text) }
}

@Composable
fun MoleculeFileCard(
  file: FileSummary,
  selected: Boolean = false,
  onClick: ((FileSummary) -> Unit)? = null,
  onContext: ((FileSummary) -> Unit)? = null,
  grid: Boolean = true,
  actions: ContentSlot? = null,
  now: Instant = Clock.System.now(),
) {
  val gap = LocalTokens.current.gap
  val modifier = Modifier.semantics { this.selected = selected }
  val action =
    if (onClick == null &&
      onContext == null
    ) {
      modifier
    } else {
      modifier.combinedClickable(onClick = { onClick?.invoke(file) }, onLongClick = onContext?.let { callback -> { callback(file) } })
    }
  val icon: ContentSlot = file.thumbnail ?: { MoleculeFileIcon(file.kind) }
  val metadata: ContentSlot = {
    Text(file.name, style = MaterialTheme.typography.titleMedium)
    if (file.kind != FileKind.Folder) {
      val size = fileSize(file.size.toDouble())
      Text(
        t("file-card.size.${size.unit.lowercase()}", "{{n}} ${size.unit}", mapOf("n" to size.n)),
        style = MaterialTheme.typography.bodySmall,
      )
    }
    file.modifiedAt?.let { Text(fileAge(LocalStrings.current, it, now), style = MaterialTheme.typography.bodySmall) }
  }
  Card(action) {
    if (grid) {
      Column(verticalArrangement = Arrangement.spacedBy(gap)) {
        icon()
        metadata()
        actions?.invoke()
      }
    } else {
      Row(horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
        icon()
        Column(Modifier.weight(1f)) { metadata() }
        actions?.invoke()
      }
    }
  }
}

@Composable
fun MoleculeFileDropzone(
  picker: FilePickerProvider,
  onFiles: (List<PickedFile>) -> Unit,
  options: FilePickerOptions = FilePickerOptions(),
  onRejected: (List<PickedFile>) -> Unit = {},
  disabled: Boolean = false,
  drops: Flow<List<PickedFile>>? = null,
  modifier: Modifier = Modifier,
  onPickError: (Exception) -> Unit = {},
  content: ContentSlot? = null,
) {
  val scope = rememberCoroutineScope()

  fun accept(files: List<PickedFile>) {
    val (accepted, rejected) = files.partition { options.accepts(it) }
    if (!options.multiple && accepted.size > 1) {
      onRejected(rejected + accepted.drop(1))
    } else if (rejected.isNotEmpty()) {
      onRejected(rejected)
    }
    if (accepted.isNotEmpty()) onFiles(if (options.multiple) accepted else accepted.take(1))
  }
  val receive by androidx.compose.runtime.rememberUpdatedState<(List<PickedFile>) -> Unit>({ files -> if (!disabled) accept(files) })
  LaunchedEffect(drops) { drops?.collect { receive(it) } }
  Button(
    modifier = modifier,
    enabled = !disabled,
    onClick = {
      scope.launch {
        try {
          receive(picker.pickFiles(options.copy(includeRejected = true)))
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
          throw cancelled
        } catch (ex: Exception) {
          onPickError(ex)
        }
      }
    },
  ) {
    if (content != null) {
      content()
    } else {
      Column {
        Text(
          if (drops ==
            null
          ) {
            t("ui.fileField.browse", "Browse files")
          } else {
            t("fileDropzone.dropHere", "Drop files here or click to browse")
          },
        )
        if (options.accept != "*") Text(t("fileDropzone.accepts", "Accepts: {{accept}}", mapOf("accept" to options.accept)))
      }
    }
  }
}
