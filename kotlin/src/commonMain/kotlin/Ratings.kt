package dev.molecule
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
fun MoleculeRatingForm(
  max: Int = 5,
  defaultRating: Int = 0,
  requireComment: Boolean = false,
  title: String? = null,
  commentPlaceholder: String = t("rating.commentPlaceholder", "Share your thoughts (optional)"),
  submitLabel: String = t("rating.submit", "Submit review"),
  onSubmit: suspend (Int, String) -> Unit,
) {
  require(max > 0 && defaultRating in 0..max)
  var rating by remember(max) { mutableStateOf(defaultRating) }
  var comment by remember { mutableStateOf("") }
  var sending by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  val focus = remember(max) { List(max) { FocusRequester() } }
  val sources = remember(max) { List(max) { MutableInteractionSource() } }
  val hover = sources.map { it.collectIsHoveredAsState().value }.indexOf(true) + 1
  val group = t("rating.label", "Rating")
  val label = t("rating.comment", "Comment")
  MoleculeCard {
    title?.let { Text(it, style = MaterialTheme.typography.titleLarge) }
    Row(Modifier.selectableGroup().horizontalScroll(rememberScrollState()).semantics { contentDescription = group }) {
      for (index in 1..max) {
        val name = t("rating.star", "{{n}} of {{max}}", mapOf("n" to index.toString(), "max" to max.toString()))
        Box(
          Modifier
            .size(LocalTokens.current.control)
            .focusRequester(focus[index - 1])
            .onPreviewKeyEvent {
              if (it.type != KeyEventType.KeyDown || it.isCtrlPressed || it.isAltPressed || it.isMetaPressed)return@onPreviewKeyEvent false
              val next =
                when (it.key) {
                  Key.DirectionRight, Key.DirectionDown -> index % max + 1
                  Key.DirectionLeft, Key.DirectionUp -> if (index == 1)max else index - 1
                  Key.MoveHome -> 1
                  Key.MoveEnd -> max
                  else -> return@onPreviewKeyEvent false
                }
              rating = next
              focus[next - 1].requestFocus()
              true
            }.hoverable(sources[index - 1])
            .semantics { contentDescription = name }
            .selectable(rating == index, !sending, Role.RadioButton) {
              rating = index
              focus[index - 1].requestFocus()
            },
          contentAlignment = Alignment.Center,
        ) {
          Text(if (index <= (if (hover == 0)rating else hover))"★" else "☆", style = MaterialTheme.typography.headlineSmall)
        }
      }
    }
    OutlinedTextField(
      comment,
      { comment = it },
      Modifier.semantics { contentDescription = label },
      enabled = !sending,
      label = { Text(label) },
      placeholder = { Text(commentPlaceholder) },
    )
    if (failed)Text(t("rating.error", "Could not submit review"), color = MaterialTheme.colorScheme.error)
    Button(enabled = !sending && rating > 0 && (!requireComment || comment.isNotBlank()), onClick = {
      if (!sending) {
        sending = true
        failed = false
        scope.launch {
          try {
            onSubmit(rating, comment)
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (ex: Exception) {
            failed = true
          } finally {
            sending = false
          }
        }
      }
    }) { Text(if (sending)t("rating.submitting", "Submitting…")else submitLabel) }
  }
}
