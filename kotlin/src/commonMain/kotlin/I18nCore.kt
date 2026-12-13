@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlin.math.abs
import kotlin.math.roundToLong
import kotlin.time.Clock
import kotlin.time.Instant

// --- I18nError ---

class I18nError(
  val i18nKey: String,
  fallback: String,
  val i18nValues: Map<String, Any?> = emptyMap(),
  cause: Throwable? = null,
) : RuntimeException(interpolateI18n(fallback, i18nValues), cause)

// --- CLDR Pluralization ---

enum class PluralCategory { Zero, One, Two, Few, Many, Other }

fun getPluralForm(
  count: Number,
  locale: String = "en",
): PluralCategory {
  val n = abs(count.toDouble())
  val i = n.toLong()
  val isInteger = n == i.toDouble()
  val lang = locale.lowercase().substringBefore('-').substringBefore('_')
  return when (lang) {
    "ar" ->
      when {
        n == 0.0 -> PluralCategory.Zero
        n == 1.0 -> PluralCategory.One
        n == 2.0 -> PluralCategory.Two
        isInteger && (i % 100L) in 3L..10L -> PluralCategory.Few
        isInteger && (i % 100L) in 11L..99L -> PluralCategory.Many
        else -> PluralCategory.Other
      }
    "ru", "uk", "sr", "hr", "bs" -> {
      val mod10 = i % 10L
      val mod100 = i % 100L
      when {
        isInteger && mod10 == 1L && mod100 != 11L -> PluralCategory.One
        isInteger && mod10 in 2L..4L && mod100 !in 12L..14L -> PluralCategory.Few
        else -> PluralCategory.Many
      }
    }
    "pl" -> {
      val mod10 = i % 10L
      val mod100 = i % 100L
      when {
        isInteger && i == 1L -> PluralCategory.One
        isInteger && mod10 in 2L..4L && mod100 !in 12L..14L -> PluralCategory.Few
        else -> PluralCategory.Many
      }
    }
    "fr", "pt" -> if (i == 0L || i == 1L) PluralCategory.One else PluralCategory.Other
    "ja", "ko", "zh", "vi", "th", "id", "tr" -> PluralCategory.Other
    else -> if (isInteger && i == 1L) PluralCategory.One else PluralCategory.Other
  }
}

// --- Interpolation ---

private val doubleBracePattern = Regex("""\{\{\s*([^}]+?)\s*}}""")
private val singleBracePattern = Regex("""\{\s*([a-zA-Z0-9_.-]+)\s*}""")

fun interpolateI18n(
  template: String,
  values: Map<String, Any?> = emptyMap(),
  skipInterpolation: Boolean = false,
): String {
  if (skipInterpolation || values.isEmpty()) return template
  val afterDouble =
    doubleBracePattern.replace(template) { match ->
      val key = match.groupValues[1].trim()
      if (key in values) values[key]?.toString().orEmpty() else match.value
    }
  return singleBracePattern.replace(afterDouble) { match ->
    val key = match.groupValues[1].trim()
    if (key in values) values[key]?.toString().orEmpty() else match.value
  }
}

// --- Nested Translation Map Helpers ---

fun flattenTranslations(
  nested: Map<String, Any?>,
  prefix: String = "",
): Map<String, String> {
  val out = linkedMapOf<String, String>()
  for ((k, v) in nested) {
    val fullKey = if (prefix.isEmpty()) k else "$prefix.$k"
    when (v) {
      is String -> out[fullKey] = v
      is Map<*, *> -> {
        @Suppress("UNCHECKED_CAST")
        out.putAll(flattenTranslations(v as Map<String, Any?>, fullKey))
      }
    }
  }
  return out
}

fun normalizeLocaleCode(code: String): String {
  val cleaned = code.trim().replace('_', '-')
  if (cleaned.equals("zhTW", ignoreCase = true)) return "zh-TW"
  if (cleaned.equals("zhCN", ignoreCase = true)) return "zh-CN"
  if (cleaned.equals("ptBR", ignoreCase = true)) return "pt-BR"
  val parts = cleaned.split('-')
  return if (parts.size == 2 && parts[1].length == 2) {
    "${parts[0].lowercase()}-${parts[1].uppercase()}"
  } else {
    cleaned
  }
}

// --- Translation & Formatting Options ---

data class TranslateOptions(
  val values: Map<String, Any?> = emptyMap(),
  val count: Number? = null,
  val defaultValue: String? = null,
  val pluralDefaults: Map<PluralCategory, String> = emptyMap(),
  val skipInterpolation: Boolean = false,
  val namespace: String? = null,
)

data class LocaleConfig(
  val code: String,
  val name: String = code,
  val nativeName: String = name,
  val direction: String = if (code.substringBefore('-') in setOf("ar", "fa", "he", "ur")) "rtl" else "ltr",
  val translations: Map<String, Any?> = emptyMap(),
  val loader: (suspend () -> Map<String, Any?>)? = null,
)

enum class RelativeTimeUnit { Second, Minute, Hour, Day, Week, Month, Year }

enum class ListFormatType { Conjunction, Disjunction, Unit }

// --- Rich Translation Nodes ---

sealed interface RichNode {
  data class Text(
    val text: String,
  ) : RichNode

  data class Element(
    val tag: String,
    val children: List<RichNode>,
  ) : RichNode
}

data class RichTranslationResult(
  val mode: String,
  val nodes: List<RichNode> = emptyList(),
  val html: String? = null,
  val diagnostic: String? = null,
)

private val portableRichTags = setOf("p", "h2", "ul", "li", "strong")

private fun decodeHtmlEntities(input: String): String =
  input
    .replace("&amp;", "&")
    .replace("&lt;", "<")
    .replace("&gt;", ">")
    .replace("&quot;", "\"")
    .replace("&#39;", "'")
    .replace("&apos;", "'")
    .replace("&nbsp;", "\u00A0")
    .replace("&#146;", "\u2019")
    .replace("&#147;", "\u201C")
    .replace("&#148;", "\u201D")
    .replace("&#150;", "\u2013")
    .replace("&#151;", "\u2014")

private fun escapeHtmlText(input: String): String =
  input
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&#39;")

fun parseRichMessage(message: String): RichTranslationResult {
  val tagRegex = Regex("""<(/?)([a-zA-Z0-9]+)([^>]*)>""")
  val stack = mutableListOf<Pair<String, MutableList<RichNode>>>()
  val root = mutableListOf<RichNode>()
  var cursor = 0
  var invalidReason: String? = null

  for (match in tagRegex.findAll(message)) {
    if (match.range.first > cursor) {
      val text = decodeHtmlEntities(message.substring(cursor, match.range.first))
      if (text.isNotEmpty()) {
        val target = stack.lastOrNull()?.second ?: root
        target += RichNode.Text(text)
      }
    }
    val closing = match.groupValues[1] == "/"
    val tag = match.groupValues[2].lowercase()
    val attrs = match.groupValues[3].trim()
    if (tag !in portableRichTags || (!closing && attrs.isNotEmpty())) {
      invalidReason = "Unsupported tag or attributes: <$tag>"
      break
    }
    if (!closing) {
      val parentTag = stack.lastOrNull()?.first
      val validNesting =
        when (tag) {
          "li" -> parentTag == "ul"
          "strong" -> parentTag in setOf("p", "h2", "li", null)
          "p", "h2", "ul" -> parentTag == null
          else -> false
        }
      if (!validNesting) {
        invalidReason = "Invalid nesting: <$tag> inside <${parentTag ?: "root"}>"
        break
      }
      stack += tag to mutableListOf()
    } else {
      if (stack.isEmpty() || stack.last().first != tag) {
        invalidReason = "Mismatched closing tag </$tag>"
        break
      }
      val (closedTag, children) = stack.removeAt(stack.lastIndex)
      val target = stack.lastOrNull()?.second ?: root
      target += RichNode.Element(closedTag, children)
    }
    cursor = match.range.last + 1
  }

  if (invalidReason == null && stack.isNotEmpty()) {
    invalidReason = "Unclosed tag <${stack.last().first}>"
  }
  if (invalidReason != null) {
    return RichTranslationResult(mode = "legacy-html", html = message, diagnostic = invalidReason)
  }
  if (cursor < message.length) {
    val tail = decodeHtmlEntities(message.substring(cursor))
    if (tail.isNotEmpty()) root += RichNode.Text(tail)
  }
  return RichTranslationResult(mode = "portable", nodes = root)
}

// --- I18nProvider Interface & SimpleI18nProvider ---

interface I18nProvider {
  fun getLocale(): String

  suspend fun setLocale(locale: String)

  fun getLocales(): List<LocaleConfig>

  fun addLocale(config: LocaleConfig)

  fun removeLocale(code: String)

  fun addTranslations(
    locale: String,
    translations: Map<String, Any?>,
    namespace: String? = null,
  )

  fun exists(
    key: String,
    namespace: String? = null,
  ): Boolean

  fun t(
    key: String,
    options: TranslateOptions = TranslateOptions(),
  ): String

  fun tRich(
    key: String,
    options: TranslateOptions = TranslateOptions(),
  ): RichTranslationResult

  fun getDirection(): String

  fun onLocaleChange(listener: (String) -> Unit): () -> Unit

  fun getRevision(): Long

  fun registerContent(
    module: String,
    loader: suspend (locale: String) -> Map<String, Any?>,
  )

  fun formatNumber(
    value: Double,
    decimals: Int? = null,
  ): String

  fun formatDate(
    epochMillis: Long?,
    relative: Boolean = false,
    nowMillis: Long = Clock.System.now().toEpochMilliseconds(),
  ): String

  fun formatRelativeTime(
    value: Double,
    unit: RelativeTimeUnit? = null,
  ): String

  fun formatList(
    items: List<String>,
    type: ListFormatType = ListFormatType.Conjunction,
  ): String
}

class SimpleI18nProvider(
  initialLocale: String = "en",
  private val fallbackLocale: String = "en",
  initialLocales: List<LocaleConfig> = listOf(LocaleConfig(code = initialLocale, name = initialLocale)),
) : I18nProvider {
  private var activeLocale: String = normalizeLocaleCode(initialLocale)
  private val configs = linkedMapOf<String, LocaleConfig>()
  private val catalogs = mutableMapOf<String, MutableMap<String, String>>()
  private val loadedLocales = mutableSetOf<String>()
  private val contentLoaders = linkedMapOf<String, suspend (String) -> Map<String, Any?>>()
  private val listeners = mutableListOf<(String) -> Unit>()
  private var revision: Long = 0L

  init {
    for (cfg in initialLocales) {
      addLocale(cfg)
    }
    if (activeLocale !in configs) {
      addLocale(LocaleConfig(code = activeLocale, name = activeLocale))
    }
  }

  override fun getLocale(): String = activeLocale

  override suspend fun setLocale(locale: String) {
    val norm = normalizeLocaleCode(locale)
    val cfg = configs[norm] ?: throw I18nError("i18n.error.unknownLocale", "Locale '$norm' is not registered.")
    if (norm !in loadedLocales && cfg.loader != null) {
      val loaded = cfg.loader.invoke()
      loadedLocales += norm
      mergeCatalog(norm, loaded, namespace = null, notify = false)
    }
    for ((_, loader) in contentLoaders) {
      val content = loader(norm)
      mergeCatalog(norm, content, namespace = null, notify = false)
    }
    activeLocale = norm
    revision++
    notifyListeners()
  }

  override fun getLocales(): List<LocaleConfig> = configs.values.toList()

  override fun addLocale(config: LocaleConfig) {
    val norm = normalizeLocaleCode(config.code)
    val created = norm !in configs
    configs[norm] = config.copy(code = norm)
    val flat = flattenTranslations(config.translations)
    val map = catalogs.getOrPut(norm) { linkedMapOf() }
    var changed = created
    for ((k, v) in flat) {
      if (map[k] != v) {
        map[k] = v
        changed = true
      }
    }
    if (changed) {
      revision++
      if (norm == activeLocale || norm == fallbackLocale) notifyListeners()
    }
  }

  override fun removeLocale(code: String) {
    val norm = normalizeLocaleCode(code)
    if (configs.remove(norm) != null) {
      catalogs.remove(norm)
      loadedLocales.remove(norm)
      revision++
      notifyListeners()
    }
  }

  override fun addTranslations(
    locale: String,
    translations: Map<String, Any?>,
    namespace: String?,
  ) {
    val norm = normalizeLocaleCode(locale)
    val created = norm !in configs
    if (created) {
      configs[norm] = LocaleConfig(code = norm, name = norm)
    }
    mergeCatalog(norm, translations, namespace, notify = true, forceNotify = created)
  }

  private fun mergeCatalog(
    norm: String,
    translations: Map<String, Any?>,
    namespace: String?,
    notify: Boolean,
    forceNotify: Boolean = false,
  ) {
    val prefix = namespace?.takeIf { it.isNotBlank() }.orEmpty()
    val flat = flattenTranslations(translations, prefix)
    val map = catalogs.getOrPut(norm) { linkedMapOf() }
    var changed = forceNotify
    for ((k, v) in flat) {
      if (map[k] != v) {
        map[k] = v
        changed = true
      }
    }
    if (changed) {
      revision++
      if (notify && (forceNotify || norm == activeLocale || norm == fallbackLocale)) {
        notifyListeners()
      }
    }
  }

  private fun lookupRaw(
    key: String,
    namespace: String?,
  ): String? {
    val fullKey = if (!namespace.isNullOrBlank()) "$namespace.$key" else key
    val chain =
      listOfNotNull(
        activeLocale,
        activeLocale.substringBefore('-').takeIf { it != activeLocale },
        fallbackLocale.takeIf { it != activeLocale },
      ).distinct()
    for (loc in chain) {
      catalogs[loc]?.get(fullKey)?.let { return it }
    }
    return null
  }

  override fun exists(
    key: String,
    namespace: String?,
  ): Boolean = lookupRaw(key, namespace) != null

  override fun t(
    key: String,
    options: TranslateOptions,
  ): String {
    val mergedValues =
      if (options.count != null && "count" !in options.values) {
        options.values + ("count" to options.count)
      } else {
        options.values
      }
    val rawTemplate: String? =
      if (options.count != null) {
        val cat = getPluralForm(options.count, activeLocale)
        val suffix = cat.name.lowercase()
        lookupRaw("${key}_$suffix", options.namespace)
          ?: lookupRaw("${key}_other", options.namespace)
          ?: lookupRaw(key, options.namespace)
          ?: options.pluralDefaults[cat]
          ?: options.pluralDefaults[PluralCategory.Other]
          ?: options.defaultValue
      } else {
        lookupRaw(key, options.namespace) ?: options.defaultValue
      }
    val template = rawTemplate ?: return key
    return interpolateI18n(template, mergedValues, options.skipInterpolation)
  }

  override fun tRich(
    key: String,
    options: TranslateOptions,
  ): RichTranslationResult {
    if (!exists(key, options.namespace) && options.defaultValue == null) {
      return RichTranslationResult(mode = "portable", nodes = listOf(RichNode.Text(key)))
    }
    val raw =
      if (options.count != null) {
        val cat = getPluralForm(options.count, activeLocale)
        lookupRaw("${key}_${cat.name.lowercase()}", options.namespace)
          ?: lookupRaw("${key}_other", options.namespace)
          ?: lookupRaw(key, options.namespace)
          ?: options.pluralDefaults[cat]
          ?: options.defaultValue
          ?: key
      } else {
        lookupRaw(key, options.namespace) ?: options.defaultValue ?: key
      }
    val parsed = parseRichMessage(raw)
    val mergedValues =
      if (options.count != null && "count" !in options.values) {
        options.values + ("count" to options.count)
      } else {
        options.values
      }
    if (parsed.mode == "legacy-html") {
      val escapedValues = mergedValues.mapValues { (_, v) -> escapeHtmlText(v?.toString().orEmpty()) }
      return parsed.copy(html = interpolateI18n(raw, escapedValues, options.skipInterpolation))
    }

    fun applyNodes(nodes: List<RichNode>): List<RichNode> =
      nodes.map { node ->
        when (node) {
          is RichNode.Text -> RichNode.Text(interpolateI18n(node.text, mergedValues, options.skipInterpolation))
          is RichNode.Element -> RichNode.Element(node.tag, applyNodes(node.children))
        }
      }
    return parsed.copy(nodes = applyNodes(parsed.nodes))
  }

  override fun getDirection(): String = configs[activeLocale]?.direction ?: "ltr"

  override fun onLocaleChange(listener: (String) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun getRevision(): Long = revision

  override fun registerContent(
    module: String,
    loader: suspend (locale: String) -> Map<String, Any?>,
  ) {
    if (module !in contentLoaders) {
      contentLoaders[module] = loader
    }
  }

  override fun formatNumber(
    value: Double,
    decimals: Int?,
  ): String = formatUtilityNumber(value, activeLocale, decimals)

  override fun formatDate(
    epochMillis: Long?,
    relative: Boolean,
    nowMillis: Long,
  ): String {
    if (epochMillis == null) return t("i18n.invalidDate", TranslateOptions(defaultValue = "Invalid Date"))
    if (relative) {
      val diffSec = (epochMillis - nowMillis) / 1_000.0
      return formatRelativeTime(diffSec)
    }
    return Instant.fromEpochMilliseconds(epochMillis).toString().substringBefore('T')
  }

  override fun formatRelativeTime(
    value: Double,
    unit: RelativeTimeUnit?,
  ): String {
    if (!value.isFinite()) return ""
    val (amount, resolvedUnit) =
      if (unit != null) {
        value.roundToLong() to unit
      } else {
        val absSec = abs(value)
        when {
          absSec < 60.0 -> value.roundToLong() to RelativeTimeUnit.Second
          absSec < 3_600.0 -> (value / 60.0).roundToLong() to RelativeTimeUnit.Minute
          absSec < 86_400.0 -> (value / 3_600.0).roundToLong() to RelativeTimeUnit.Hour
          absSec < 604_800.0 -> (value / 86_400.0).roundToLong() to RelativeTimeUnit.Day
          absSec < 2_592_000.0 -> (value / 604_800.0).roundToLong() to RelativeTimeUnit.Week
          absSec < 31_536_000.0 -> (value / 2_592_000.0).roundToLong() to RelativeTimeUnit.Month
          else -> (value / 31_536_000.0).roundToLong() to RelativeTimeUnit.Year
        }
      }
    val absAmt = abs(amount)
    val label =
      when (resolvedUnit) {
        RelativeTimeUnit.Second -> if (absAmt == 1L) "second" else "seconds"
        RelativeTimeUnit.Minute -> if (absAmt == 1L) "minute" else "minutes"
        RelativeTimeUnit.Hour -> if (absAmt == 1L) "hour" else "hours"
        RelativeTimeUnit.Day -> if (absAmt == 1L) "day" else "days"
        RelativeTimeUnit.Week -> if (absAmt == 1L) "week" else "weeks"
        RelativeTimeUnit.Month -> if (absAmt == 1L) "month" else "months"
        RelativeTimeUnit.Year -> if (absAmt == 1L) "year" else "years"
      }
    return when {
      amount < 0L -> "$absAmt $label ago"
      amount > 0L -> "in $absAmt $label"
      else -> "now"
    }
  }

  override fun formatList(
    items: List<String>,
    type: ListFormatType,
  ): String {
    if (items.isEmpty()) return ""
    if (items.size == 1) return items.first()
    val connector =
      when (type) {
        ListFormatType.Conjunction -> "and"
        ListFormatType.Disjunction -> "or"
        ListFormatType.Unit -> null
      }
    if (connector == null) return items.joinToString(", ")
    if (items.size == 2) return "${items[0]} $connector ${items[1]}"
    return items.dropLast(1).joinToString(", ") + ", $connector " + items.last()
  }

  private fun notifyListeners() {
    listeners.toList().forEach { it(activeLocale) }
  }
}

fun createSimpleI18nProvider(
  initialLocale: String = "en",
  fallbackLocale: String = "en",
  initialLocales: List<LocaleConfig> = listOf(LocaleConfig(code = initialLocale, name = initialLocale)),
): I18nProvider = SimpleI18nProvider(initialLocale, fallbackLocale, initialLocales)

val i18nKey = Key<I18nProvider>("i18n")

fun Registry.setI18nProvider(provider: I18nProvider) = bond(i18nKey, provider)

fun Registry.hasI18nProvider(): Boolean = isBonded(i18nKey)

fun Registry.getI18nProvider(): I18nProvider = get(i18nKey) ?: createSimpleI18nProvider().also { bond(i18nKey, it) }

fun Registry.registerLocaleModule(
  code: String,
  translations: Map<String, Any?>,
) {
  getI18nProvider().addTranslations(normalizeLocaleCode(code), translations)
}
