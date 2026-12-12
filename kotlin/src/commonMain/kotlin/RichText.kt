package dev.molecule

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextDecoration

enum class TextFormat(
  val fallback: String,
  val style: SpanStyle?,
) {
  Bold("Bold", SpanStyle(fontWeight = FontWeight.Bold)),
  Italic("Italic", SpanStyle(fontStyle = FontStyle.Italic)),
  Underline("Underline", SpanStyle(textDecoration = TextDecoration.Underline)),
  Strike("Strikethrough", SpanStyle(textDecoration = TextDecoration.LineThrough)),
  Clean("Clear formatting", null),
}

/** Toggle a style inside the selection, preserving the unaffected portions of overlapping spans. */
fun TextFieldValue.formatSelection(format: TextFormat): TextFieldValue {
  if (selection.collapsed) return this
  val start = selection.min
  val end = selection.max
  val style = format.style
  val spans = annotatedString.spanStyles
  val remove = spans.any { it.item == style && it.start <= start && it.end >= end }
  val result =
    buildAnnotatedString {
      append(text)
      spans.forEach { span ->
        if ((style != null && span.item != style) || span.end <= start || span.start >= end) {
          addStyle(span.item, span.start, span.end)
        } else {
          if (span.start < start) addStyle(span.item, span.start, start)
          if (span.end > end) addStyle(span.item, end, span.end)
        }
      }
      if (!remove && style != null) addStyle(style, start, end)
    }
  return copy(annotatedString = result)
}

fun AnnotatedString.toRichHtml(): String =
  buildString {
    val boundaries = (spanStyles.flatMap { listOf(it.start, it.end) } + listOf(0, this@toRichHtml.length)).distinct().sorted()
    boundaries.zipWithNext { start, end ->
      val active =
        spanStyles
          .filter { it.start <= start && it.end >= end }
          .mapNotNull { span ->
            when (span.item) {
              TextFormat.Bold.style -> "strong"
              TextFormat.Italic.style -> "em"
              TextFormat.Underline.style -> "u"
              TextFormat.Strike.style -> "s"
              else -> null
            }
          }.distinct()
      active.forEach { append("<$it>") }
      append(
        this@toRichHtml
          .text
          .substring(start, end)
          .replace("&", "&amp;")
          .replace("<", "&lt;")
          .replace(">", "&gt;")
          .replace("\n", "<br>"),
      )
      active.asReversed().forEach { append("</$it>") }
    }
  }

@Composable
fun MoleculeRichTextEditor(
  value: TextFieldValue,
  onChange: (TextFieldValue) -> Unit,
  modifier: Modifier = Modifier,
  readOnly: Boolean = false,
  formats: List<TextFormat> = TextFormat.entries,
) {
  Column(modifier) {
    if (!readOnly) {
      Row(Modifier.horizontalScroll(rememberScrollState())) {
        formats.forEach { format ->
          TextButton(enabled = !value.selection.collapsed, onClick = { onChange(value.formatSelection(format)) }) {
            Text(t("richText." + format.name.lowercase(), format.fallback))
          }
        }
      }
    }
    OutlinedTextField(value, onChange, Modifier.fillMaxWidth(), readOnly = readOnly, label = { Text(t("editor.content", "Content")) })
  }
}
