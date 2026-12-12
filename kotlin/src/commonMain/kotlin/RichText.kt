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
  val remove =
    style != null &&
      isStyleCoveredAcross(spans.filter { it.item == style }, start, end)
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

private fun isStyleCoveredAcross(
  matching: List<AnnotatedString.Range<SpanStyle>>,
  start: Int,
  end: Int,
): Boolean {
  var cursor = start
  val sorted = matching.filter { it.end > start && it.start < end }.sortedBy { it.start }
  for (span in sorted) {
    if (span.start > cursor) return false
    if (span.end > cursor) cursor = span.end
    if (cursor >= end) return true
  }
  return cursor >= end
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

enum class RichTextFormatType(
  val wire: String,
) {
  Bold("bold"),
  Italic("italic"),
  Underline("underline"),
  Strike("strike"),
  Link("link"),
  Image("image"),
  Video("video"),
  Blockquote("blockquote"),
  CodeBlock("code-block"),
  Header("header"),
  List("list"),
  Indent("indent"),
  Align("align"),
  Color("color"),
  Background("background"),
  Font("font"),
  Size("size"),
  Script("script"),
  Direction("direction"),
  Clean("clean"),
}

data class RichTextRange(
  val index: Int,
  val length: Int = 0,
)

data class RichTextValue(
  val text: String,
  val html: String,
)

enum class RichTextChangeSource { User, Api, Silent }

enum class RichTextEventType { TextChange, SelectionChange, Focus, Blur }

data class RichTextToolbarPreset(
  val name: String,
  val groups: kotlin.collections.List<kotlin.collections.List<RichTextFormatType>>,
)

object DefaultRichTextToolbars {
  val minimal =
    RichTextToolbarPreset(
      "minimal",
      listOf(listOf(RichTextFormatType.Bold, RichTextFormatType.Italic, RichTextFormatType.Underline, RichTextFormatType.Link)),
    )
  val standard =
    RichTextToolbarPreset(
      "standard",
      listOf(
        listOf(
          RichTextFormatType.Header,
          RichTextFormatType.Bold,
          RichTextFormatType.Italic,
          RichTextFormatType.Underline,
          RichTextFormatType.Strike,
        ),
        listOf(
          RichTextFormatType.List,
          RichTextFormatType.Blockquote,
          RichTextFormatType.CodeBlock,
          RichTextFormatType.Link,
          RichTextFormatType.Clean,
        ),
      ),
    )
  val full =
    RichTextToolbarPreset(
      "full",
      listOf(
        listOf(RichTextFormatType.Font, RichTextFormatType.Size, RichTextFormatType.Header),
        listOf(
          RichTextFormatType.Bold,
          RichTextFormatType.Italic,
          RichTextFormatType.Underline,
          RichTextFormatType.Strike,
          RichTextFormatType.Color,
          RichTextFormatType.Background,
          RichTextFormatType.Script,
        ),
        listOf(
          RichTextFormatType.List,
          RichTextFormatType.Indent,
          RichTextFormatType.Align,
          RichTextFormatType.Direction,
          RichTextFormatType.Blockquote,
          RichTextFormatType.CodeBlock,
        ),
        listOf(RichTextFormatType.Link, RichTextFormatType.Image, RichTextFormatType.Video, RichTextFormatType.Clean),
      ),
    )
  val all: Map<String, RichTextToolbarPreset> = mapOf("minimal" to minimal, "standard" to standard, "full" to full)
}

private val unsafeTagRegex =
  Regex("<(script|style|iframe|object|embed|form)[^>]*>.*?</\\1>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
private val eventAttrRegex = Regex("\\s+on[a-z]+\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)", RegexOption.IGNORE_CASE)
private val jsProtoRegex = Regex("(href|src)\\s*=\\s*([\"']?)\\s*javascript:[^\"'\\s>]*\\2", RegexOption.IGNORE_CASE)
private val htmlTagRegex = Regex("<[^>]+>")

fun sanitizeRichHtml(rawHtml: String): String =
  rawHtml
    .replace(unsafeTagRegex, "")
    .replace(eventAttrRegex, "")
    .replace(jsProtoRegex, "$1=\"\"")

fun htmlToRichTextValue(rawHtml: String): RichTextValue {
  val safeHtml = sanitizeRichHtml(rawHtml)
  val plain =
    safeHtml
      .replace(Regex("<br\\s*/?>", RegexOption.IGNORE_CASE), "\n")
      .replace(htmlTagRegex, "")
      .replace("&lt;", "<")
      .replace("&gt;", ">")
      .replace("&quot;", "\"")
      .replace("&#39;", "'")
      .replace("&amp;", "&")
  return RichTextValue(text = plain, html = safeHtml)
}

fun textToRichTextValue(text: String): RichTextValue {
  val escaped =
    text
      .replace("&", "&amp;")
      .replace("<", "&lt;")
      .replace(">", "&gt;")
      .replace("\"", "&quot;")
      .replace("'", "&#39;")
      .replace("\n", "<br>")
  return RichTextValue(text = text, html = if (escaped.isEmpty()) "" else "<p>$escaped</p>")
}

fun createEmptyRichTextValue(): RichTextValue = RichTextValue(text = "", html = "")

interface RichTextEditorController {
  fun getValue(): RichTextValue

  fun setValue(
    value: RichTextValue,
    source: RichTextChangeSource = RichTextChangeSource.Api,
  )

  fun getText(): String = getValue().text

  fun getHtml(): String = getValue().html

  fun getLength(): Int = getText().length

  fun insertText(
    index: Int,
    text: String,
    source: RichTextChangeSource = RichTextChangeSource.Api,
  )

  fun insertHtml(
    index: Int,
    html: String,
    source: RichTextChangeSource = RichTextChangeSource.Api,
  )

  fun deleteText(
    index: Int,
    length: Int,
    source: RichTextChangeSource = RichTextChangeSource.Api,
  )

  fun format(
    format: RichTextFormatType,
    value: Any? = true,
  )

  fun formatText(
    index: Int,
    length: Int,
    format: RichTextFormatType,
    value: Any? = true,
  )

  fun removeFormat(
    index: Int,
    length: Int,
  )

  fun getSelection(): RichTextRange?

  fun setSelection(range: RichTextRange?)

  fun focus()

  fun blur()

  fun hasFocus(): Boolean

  fun enable(enabled: Boolean = true)

  fun disable() = enable(false)

  fun isEnabled(): Boolean

  fun on(
    event: RichTextEventType,
    handler: (RichTextChangeSource) -> Unit,
  ): () -> Unit

  fun destroy()
}

data class RichTextEditorOptions(
  val initialValue: RichTextValue = createEmptyRichTextValue(),
  val placeholder: String = "",
  val readOnly: Boolean = false,
  val toolbar: RichTextToolbarPreset = DefaultRichTextToolbars.standard,
)

interface RichTextProvider {
  val name: String

  fun createEditor(options: RichTextEditorOptions = RichTextEditorOptions()): RichTextEditorController

  fun getToolbarPresets(): Map<String, RichTextToolbarPreset> = DefaultRichTextToolbars.all

  fun htmlToValue(html: String): RichTextValue = htmlToRichTextValue(html)

  fun textToValue(text: String): RichTextValue = textToRichTextValue(text)

  fun createEmptyValue(): RichTextValue = createEmptyRichTextValue()
}

val richTextKey = Key<RichTextProvider>("rich-text")

class DefaultRichTextEditor(
  options: RichTextEditorOptions = RichTextEditorOptions(),
) : RichTextEditorController {
  private var value =
    htmlToRichTextValue(options.initialValue.html).let {
      if (options.initialValue.html.isEmpty() && options.initialValue.text.isNotEmpty()) {
        textToRichTextValue(options.initialValue.text)
      } else {
        it
      }
    }
  private var selection: RichTextRange? = null
  private var focused = false
  private var enabled = !options.readOnly
  private var destroyed = false
  private val activeFormats = mutableMapOf<RichTextFormatType, Any?>()
  private val listeners = mutableMapOf<RichTextEventType, MutableSet<(RichTextChangeSource) -> Unit>>()

  override fun getValue(): RichTextValue = value

  override fun setValue(
    value: RichTextValue,
    source: RichTextChangeSource,
  ) {
    if (destroyed) return
    this.value = if (value.html.isNotEmpty()) htmlToRichTextValue(value.html) else textToRichTextValue(value.text)
    emit(RichTextEventType.TextChange, source)
  }

  override fun insertText(
    index: Int,
    text: String,
    source: RichTextChangeSource,
  ) {
    if (destroyed) return
    val pos = index.coerceIn(0, value.text.length)
    val next = value.text.substring(0, pos) + text + value.text.substring(pos)
    value = textToRichTextValue(next)
    emit(RichTextEventType.TextChange, source)
  }

  override fun insertHtml(
    index: Int,
    html: String,
    source: RichTextChangeSource,
  ) {
    if (destroyed) return
    val safe = htmlToRichTextValue(html)
    val pos = index.coerceIn(0, value.text.length)
    val nextText = value.text.substring(0, pos) + safe.text + value.text.substring(pos)
    value = RichTextValue(text = nextText, html = value.html + safe.html)
    emit(RichTextEventType.TextChange, source)
  }

  override fun deleteText(
    index: Int,
    length: Int,
    source: RichTextChangeSource,
  ) {
    if (destroyed || length <= 0) return
    val start = index.coerceIn(0, value.text.length)
    val end = (start + length).coerceIn(start, value.text.length)
    val next = value.text.removeRange(start, end)
    value = textToRichTextValue(next)
    emit(RichTextEventType.TextChange, source)
  }

  override fun format(
    format: RichTextFormatType,
    value: Any?,
  ) {
    if (destroyed) return
    if (format == RichTextFormatType.Clean) {
      activeFormats.clear()
    } else if (value == false || value == null) {
      activeFormats.remove(format)
    } else {
      activeFormats[format] = value
    }
    emit(RichTextEventType.TextChange, RichTextChangeSource.Api)
  }

  override fun formatText(
    index: Int,
    length: Int,
    format: RichTextFormatType,
    value: Any?,
  ) {
    setSelection(RichTextRange(index, length))
    format(format, value)
  }

  override fun removeFormat(
    index: Int,
    length: Int,
  ) {
    setSelection(RichTextRange(index, length))
    activeFormats.clear()
    emit(RichTextEventType.TextChange, RichTextChangeSource.Api)
  }

  fun currentFormats(): Map<RichTextFormatType, Any?> = activeFormats.toMap()

  override fun getSelection(): RichTextRange? = selection

  override fun setSelection(range: RichTextRange?) {
    if (destroyed) return
    selection = range
    emit(RichTextEventType.SelectionChange, RichTextChangeSource.Api)
  }

  override fun focus() {
    if (destroyed || focused) return
    focused = true
    emit(RichTextEventType.Focus, RichTextChangeSource.Api)
  }

  override fun blur() {
    if (destroyed || !focused) return
    focused = false
    emit(RichTextEventType.Blur, RichTextChangeSource.Api)
  }

  override fun hasFocus(): Boolean = focused

  override fun enable(enabled: Boolean) {
    this.enabled = enabled
  }

  override fun isEnabled(): Boolean = enabled

  override fun on(
    event: RichTextEventType,
    handler: (RichTextChangeSource) -> Unit,
  ): () -> Unit {
    val set = listeners.getOrPut(event) { LinkedHashSet() }
    set.add(handler)
    return { set.remove(handler) }
  }

  override fun destroy() {
    destroyed = true
    focused = false
    listeners.clear()
  }

  private fun emit(
    event: RichTextEventType,
    source: RichTextChangeSource,
  ) {
    if (source == RichTextChangeSource.Silent) return
    listeners[event]?.toList()?.forEach { it(source) }
  }
}

object ComposeRichTextProvider : RichTextProvider {
  override val name: String = "compose"

  override fun createEditor(options: RichTextEditorOptions): RichTextEditorController = DefaultRichTextEditor(options)
}

@Composable
fun MoleculeRichTextEditor(
  value: TextFieldValue,
  onChange: (TextFieldValue) -> Unit,
  modifier: Modifier = Modifier,
  readOnly: Boolean = false,
  formats: List<TextFormat> = TextFormat.entries,
  placeholder: String? = null,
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
    OutlinedTextField(
      value,
      onChange,
      Modifier.fillMaxWidth(),
      readOnly = readOnly,
      label = { Text(t("editor.content", "Content")) },
      placeholder = placeholder?.let { p -> { Text(p) } },
    )
  }
}
