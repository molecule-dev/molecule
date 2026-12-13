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
  val linkTarget: String? = null,
)

val MARKDOWN_ELEMENTS: Set<String> =
  "a img p h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tr th td pre code blockquote hr em strong del input footnotes"
    .split(" ")
    .toSet()

private val tags = MARKDOWN_ELEMENTS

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
    var codeLang: String? = null
    val heading = Regex("""^(#{1,6})\s+(.+)$""")
    val orderedItem = Regex("""^\d+\.\s+(.+)$""")
    val hrRegex = Regex("""^\s*(?:---+|___+|\*\*\*+)\s*$""")
    val tableSep = Regex("""^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$""")
    var fenced = false
    val lines = markdown.lines()
    var lineIdx = 0
    while (lineIdx < lines.size) {
      val line = lines[lineIdx]
      if (line.startsWith("```")) {
        if (fenced) {
          blocks.add(MarkdownBlock("pre", code.joinToString("\n"), codeLang))
          code.clear()
          codeLang = null
        } else {
          codeLang = line.removePrefix("```").trim().takeIf { it.isNotEmpty() }
        }
        fenced = !fenced
        lineIdx++
        continue
      }
      if (fenced) {
        code.add(line)
        lineIdx++
        continue
      }
      if (options.gfm && line.contains('|') && lineIdx + 1 < lines.size && tableSep.matches(lines[lineIdx + 1])) {
        val tableLines = mutableListOf(line)
        lineIdx += 2
        while (lineIdx < lines.size && lines[lineIdx].isNotBlank() && lines[lineIdx].contains('|')) {
          tableLines += lines[lineIdx]
          lineIdx++
        }
        blocks.add(MarkdownBlock("table", tableLines.joinToString("\n")))
        continue
      }
      val match = heading.matchEntire(line)
      val olMatch = orderedItem.matchEntire(line)
      when {
        match != null -> {
          val level = match.groupValues[1].length
          val body = match.groupValues[2]
          val label = inlineMarkdown(body).text
          val id = slugger.slug(label)
          headings.add(TocEntry(id, label, level))
          blocks.add(MarkdownBlock("h$level", body, id))
        }
        hrRegex.matches(line) -> blocks.add(MarkdownBlock("hr", ""))
        olMatch != null -> blocks.add(MarkdownBlock("oli", olMatch.groupValues[1]))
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
      lineIdx++
    }
    if (fenced) blocks.add(MarkdownBlock("pre", code.joinToString("\n"), codeLang))

    fun open(
      tag: String,
      extra: String = "",
    ): String =
      buildString {
        append("<$tag$extra")
        options.elementAttributes[tag]?.forEach { (key, value) -> append(" $key=\"${escapeAttributeValue(value)}\"") }
        append(">")
      }

    val imagePattern = Regex("""!\[([^]]*)]\(([^)]+)\)""")

    fun renderInline(text: String): String {
      val withImages =
        imagePattern.replace(text) { m ->
          val alt = m.groupValues[1]
          val src = m.groupValues[2].trim()
          if (isRefusedMarkdownUrl(src, options.sanitize)) {
            escapeAttributeValue(alt)
          } else {
            "\u0000IMG\u0001${escapeAttributeValue(src)}\u0001${escapeAttributeValue(alt)}\u0000"
          }
        }
      val rendered =
        buildString {
          pieces(withImages, options.gfm) { style, pieceText, url ->
            val escaped = if (options.sanitize) escapeAttributeValue(pieceText) else pieceText
            when {
              style.isEmpty() -> append(if (options.breaks) escaped.replace("\n", "<br>") else escaped)
              url != null && isRefusedMarkdownUrl(url, options.sanitize) -> append(escapeAttributeValue(pieceText))
              url != null -> {
                val effectiveTarget = options.linkTarget ?: if (options.newWindow) "_blank" else null
                val targetAttr =
                  when (effectiveTarget) {
                    "_blank" -> " target=\"_blank\" rel=\"noopener noreferrer\""
                    "_self" -> " target=\"_self\""
                    else -> ""
                  }
                append(open("a", " href=\"${escapeAttributeValue(url)}\"$targetAttr") + escapeAttributeValue(pieceText) + "</a>")
              }
              else -> append(open(style) + escapeAttributeValue(pieceText) + "</$style>")
            }
          }
        }
      return Regex("\u0000IMG\u0001([^\u0000\u0001]*)\u0001([^\u0000]*)\u0000").replace(rendered) { m ->
        val src = m.groupValues[1]
        val alt = m.groupValues[2]
        open("img", " src=\"$src\" alt=\"$alt\"").dropLast(1) + "/>"
      }
    }

    val html =
      buildString {
        var listKind: String? = null

        fun closeListIfNeeded(nextKind: String?) {
          if (listKind != null && listKind != nextKind) {
            append("</$listKind>")
            listKind = null
          }
        }

        for (block in blocks) {
          val tag = block.tag
          when (tag) {
            "li", "oli" -> {
              val needed = if (tag == "oli") "ol" else "ul"
              closeListIfNeeded(needed)
              if (listKind == null) {
                append(open(needed))
                listKind = needed
              }
              var body = block.text
              var checkboxPrefix = ""
              if (options.gfm && tag == "li") {
                if (body.startsWith("[x] ") || body.startsWith("[X] ")) {
                  checkboxPrefix = open("input", " type=\"checkbox\" checked disabled").dropLast(1) + "/> "
                  body = body.drop(4)
                } else if (body.startsWith("[ ] ")) {
                  checkboxPrefix = open("input", " type=\"checkbox\" disabled").dropLast(1) + "/> "
                  body = body.drop(4)
                }
              }
              append(open("li") + checkboxPrefix + renderInline(body) + "</li>")
            }
            "" -> closeListIfNeeded(null)
            "hr" -> {
              closeListIfNeeded(null)
              append(open("hr").dropLast(1) + "/>")
            }
            "table" -> {
              closeListIfNeeded(null)
              val rows =
                block.text.lines().map { row ->
                  row
                    .trim()
                    .trim('|')
                    .split('|')
                    .map { it.trim() }
                }
              if (rows.isNotEmpty()) {
                append(open("table"))
                append(open("thead") + open("tr"))
                for (h in rows.first()) append(open("th") + renderInline(h) + "</th>")
                append("</tr></thead>")
                append(open("tbody"))
                for (r in rows.drop(1)) {
                  append(open("tr"))
                  for (cell in r) append(open("td") + renderInline(cell) + "</td>")
                  append("</tr>")
                }
                append("</tbody></table>")
              }
            }
            "pre" -> {
              closeListIfNeeded(null)
              append(open("pre"))
              val langAttr = block.id?.let { " class=\"language-${escapeAttributeValue(it)}\"" } ?: ""
              append(open("code", langAttr) + escapeAttributeValue(block.text) + "</code></pre>")
            }
            else -> {
              closeListIfNeeded(null)
              append(open(tag, block.id?.let { " id=\"${escapeAttributeValue(it)}\"" } ?: ""))
              append(renderInline(block.text))
              append("</$tag>")
            }
          }
        }
        closeListIfNeeded(null)
      }
    return RenderedMarkdown(html, headings, blocks)
  }
}

fun Registry.setMarkdownProvider(provider: MarkdownProvider) = bond(markdownKey, provider)

fun Registry.getMarkdownProvider(): MarkdownProvider? = get(markdownKey)

fun Registry.hasMarkdownProvider(): Boolean = isBonded(markdownKey)

fun Registry.requireMarkdownProvider(): MarkdownProvider =
  get(markdownKey) ?: error("Markdown provider not configured. Bond a markdown provider first.")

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
