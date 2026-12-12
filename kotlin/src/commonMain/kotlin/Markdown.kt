package dev.molecule
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle

class HeadingSlugger(
  private val base: ((String) -> String)? = null,
) {
  private val used = mutableSetOf<String>()

  fun slug(text: String): String {
    val value =
      if (base != null) {
        base.invoke(text).ifEmpty { "section" }
      } else {
        val normalized =
          text
            .lowercase()
            .filter {
              it.isLetterOrDigit() || it.isWhitespace() || it == '-' || it == '_' ||
                it.category in
                setOf(
                  CharCategory.NON_SPACING_MARK,
                  CharCategory.COMBINING_SPACING_MARK,
                  CharCategory.ENCLOSING_MARK,
                  CharCategory.LETTER_NUMBER,
                  CharCategory.OTHER_NUMBER,
                )
            }.trim()
            .replace(Regex("""[\s_-]+"""), "-")
        normalized.takeIf {
          it.any { ch ->
            ch.isLetterOrDigit() ||
              ch.category in setOf(CharCategory.LETTER_NUMBER, CharCategory.OTHER_NUMBER)
          }
        }
          ?: "section"
      }
    if (used.add(value))return value
    var suffix = 2
    while (!used.add("$value-$suffix"))suffix++
    return "$value-$suffix"
  }
}

private val safeSchemes = setOf("http", "https", "mailto", "tel", "irc", "ircs", "xmpp")

private fun schemeOf(url: String): String? {
  val clean = url.filterNot { it.isWhitespace() || it.code <= 31 || it.code in 127..159 || it == '\uFEFF' }
  return Regex("""^([a-zA-Z][a-zA-Z0-9+.-]*):""")
    .find(clean)
    ?.groupValues
    ?.get(1)
    ?.lowercase()
}

fun isSafeMarkdownUrl(url: String) = schemeOf(url)?.let { it in safeSchemes } ?: true

fun isRefusedMarkdownUrl(
  url: String,
  sanitize: Boolean = true,
) = if (sanitize) {
  !isSafeMarkdownUrl(url)
} else {
  schemeOf(url) in
    setOf("javascript", "vbscript")
}

data class MarkdownOptions(
  val sanitize: Boolean = true,
  val gfm: Boolean = true,
  val breaks: Boolean = false,
  val elementAttributes: Map<String, Map<String, String>> = emptyMap(),
  val newWindow: Boolean = false,
)

private val tags =
  "a img p h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tr th td pre code blockquote hr em strong del input footnotes"
    .split(
      " ",
    )

fun checkElementAttributes(attributes: Map<String, Map<String, String>>) {
  for ((tag, names) in attributes) {
    require(tag in tags)
    for (name in names.keys) {
      val key = name.lowercase()
      require(key !in setOf("src", "id", "href") && !key.startsWith("on"))
      require(key.isNotEmpty() && key.none { it.isWhitespace() || it in "\"'/>=" || it.code < 32 })
    }
  }
}

fun escapeAttributeValue(value: String) =
  value
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&#39;")

data class TocEntry(
  val id: String,
  val text: String,
  val level: Int,
)

data class MarkdownBlock(
  val tag: String,
  val text: String,
  val id: String? = null,
)

data class RenderedMarkdown(
  val html: String,
  val toc: List<TocEntry>,
  val blocks: List<MarkdownBlock>,
)

interface MarkdownProvider {
  val name: String

  fun render(
    markdown: String,
    options: MarkdownOptions = MarkdownOptions(),
  ): RenderedMarkdown
}

val markdownKey = Key<MarkdownProvider>("markdown")
private val tokens = Regex("""\*\*([^*]+)\*\*|`([^`]+)`|\*([^*]+)\*|~~([^~]+)~~|\[([^\]]+)\]\(([^)]+)\)""")

private fun pieces(
  source: String,
  gfm: Boolean,
  emit: (String, String, String?) -> Unit,
) {
  var start = 0
  for (match in tokens.findAll(source)) {
    if (start < match.range.first)emit("", source.substring(start, match.range.first), null)
    val index = (1..5).first { match.groups[it] != null }
    val tag = listOf("", "strong", "code", "em", "del", "a")[index]
    if (!gfm && tag == "del") {
      emit("", match.value, null)
    } else {
      emit(tag, match.groupValues[index], match.groups[6]?.value)
    }
    start = match.range.last + 1
  }
  if (start < source.length)emit("", source.substring(start), null)
}

fun inlineMarkdown(
  source: String,
  mono: FontFamily = FontFamily.Monospace,
) = buildAnnotatedString {
  pieces(source, true) { tag, text, href ->
    when (tag) {
      "code" -> withStyle(SpanStyle(fontFamily = mono)) { append(text) }
      "strong" -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(text) }
      "em" -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { append(text) }
      "del" -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { append(text) }
      "a" ->
        if (href != null && isSafeMarkdownUrl(href)) {
          withLink(LinkAnnotation.Url(href)) { withStyle(SpanStyle(textDecoration = TextDecoration.Underline)) { append(text) } }
        } else {
          append(text)
        }
      else -> append(text)
    }
  }
}

object ComposeMarkdown : MarkdownProvider {
  override val name = "compose"

  override fun render(
    markdown: String,
    options: MarkdownOptions,
  ): RenderedMarkdown {
    checkElementAttributes(options.elementAttributes)
    val headings = mutableListOf<TocEntry>()
    val blocks = mutableListOf<MarkdownBlock>()
    val slugger = HeadingSlugger()
    val code = mutableListOf<String>()
    val heading = Regex("""^(#{1,6})\s+(.+)$""")
    var fenced = false
    for (line in markdown.lines()) {
      if (line.startsWith("```")) {
        if (fenced) {
          blocks.add(MarkdownBlock("pre", code.joinToString("\n")))
          code.clear()
        }
        fenced = !fenced
        continue
      }
      if (fenced) {
        code.add(line)
        continue
      }
      val match = heading.matchEntire(line)
      when {
        match != null -> {
          val level = match.groupValues[1].length
          val body = match.groupValues[2]
          val label = inlineMarkdown(body).text
          val id = slugger.slug(label)
          headings.add(TocEntry(id, label, level))
          blocks.add(MarkdownBlock("h$level", body, id))
        }
        line.startsWith("- ") || line.startsWith("* ") -> blocks.add(MarkdownBlock("li", line.drop(2)))
        line.startsWith("> ") -> blocks.add(MarkdownBlock("blockquote", line.drop(2)))
        line.isBlank() -> blocks.add(MarkdownBlock("", ""))
        else -> {
          val last = blocks.lastOrNull()
          if (last?.tag == "p") {
            blocks[blocks.lastIndex] = last.copy(text = last.text + "\n" + line)
          } else {
            blocks.add(MarkdownBlock("p", line))
          }
        }
      }
    }
    if (fenced)blocks.add(MarkdownBlock("pre", code.joinToString("\n")))

    fun open(
      tag: String,
      extra: String = "",
    ): String =
      buildString {
        append("<$tag$extra")
        options.elementAttributes[tag]?.forEach { (key, value) -> append(" $key=\"${escapeAttributeValue(value)}\"") }
        append(">")
      }
    val html =
      buildString {
        var listing = false
        for (block in blocks) {
          val tag = block.tag
          if (listing && tag != "li")append("</ul>")
          if (!listing && tag == "li")append(open("ul"))
          listing = tag == "li"
          if (tag.isEmpty())continue
          append(open(tag, block.id?.let { " id=\"${escapeAttributeValue(it)}\"" } ?: ""))
          if (tag == "pre") {
            append(open("code") + escapeAttributeValue(block.text) + "</code>")
          } else {
            pieces(block.text, options.gfm) { style, text, url ->
              val escaped = escapeAttributeValue(text)
              when {
                style.isEmpty() -> append(if (options.breaks)escaped.replace("\n", "<br>") else escaped)
                url != null && isRefusedMarkdownUrl(url, options.sanitize) -> append(escaped)
                url != null -> {
                  val target = if (options.newWindow)" target=\"_blank\" rel=\"noopener noreferrer\"" else ""
                  append(open("a", " href=\"${escapeAttributeValue(url)}\"$target") + escaped + "</a>")
                }
                else -> append(open(style) + escaped + "</$style>")
              }
            }
          }
          append("</$tag>")
        }
        if (listing)append("</ul>")
      }
    return RenderedMarkdown(html, headings, blocks)
  }
}

@Composable
fun MoleculeMarkdown(
  source: String,
  provider: MarkdownProvider = ComposeMarkdown,
) {
  val blocks = remember(source, provider) { provider.render(source).blocks }
  val mono = moleculeFont(FontRole.Mono)
  val styles = MaterialTheme.typography
  Column {
    for (block in blocks) {
      when (block.tag) {
        "pre" -> Text(block.text, style = styles.bodyMedium.copy(fontFamily = mono))
        "li" -> Text(inlineMarkdown("• " + block.text, mono))
        "blockquote" -> Text(inlineMarkdown(block.text, mono), fontStyle = FontStyle.Italic)
        else -> {
          val style =
            when (block.tag) {
              "h1" -> styles.headlineLarge
              "h2" -> styles.headlineMedium
              "h3" -> styles.headlineSmall
              "h4" -> styles.titleLarge
              "h5" -> styles.titleMedium
              "h6" -> styles.titleSmall
              else -> styles.bodyMedium
            }
          val modifier = if (block.id == null)Modifier else Modifier.semantics { heading() }
          Text(inlineMarkdown(block.text, mono), modifier, style = style)
        }
      }
    }
  }
}
