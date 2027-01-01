package dev.molecule

import androidx.compose.foundation.layout.Box
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

// ============================================================================
// 1. @molecule/app-i18n-default (+ angular/react/solid/svelte/vue aliases)
// ============================================================================

/** Text direction of a locale (`@molecule/app-i18n-default`). */
enum class TextDirection(
  val wire: String,
) {
  Ltr("ltr"),
  Rtl("rtl"),
}

/** Static metadata for one language in the canonical 80-language catalog. */
data class LanguageDefinition(
  val code: String,
  val name: String,
  val direction: TextDirection,
)

/**
 * Canonical 80-language catalog (`@molecule/app-i18n-default`), including 4 RTL codes
 * (`ar`, `fa`, `he`, `ur`) and 2 regional codes (`es-MX`, `zh-TW`).
 */
val LANGUAGE_DEFINITIONS: List<LanguageDefinition> =
  listOf(
    LanguageDefinition("en", "English", TextDirection.Ltr),
    LanguageDefinition("af", "Afrikaans", TextDirection.Ltr),
    LanguageDefinition("am", "አማርኛ", TextDirection.Ltr),
    LanguageDefinition("ar", "العربية", TextDirection.Rtl),
    LanguageDefinition("az", "Azərbaycan", TextDirection.Ltr),
    LanguageDefinition("be", "Беларуская", TextDirection.Ltr),
    LanguageDefinition("bg", "Български", TextDirection.Ltr),
    LanguageDefinition("bn", "বাংলা", TextDirection.Ltr),
    LanguageDefinition("bs", "Bosanski", TextDirection.Ltr),
    LanguageDefinition("ca", "Català", TextDirection.Ltr),
    LanguageDefinition("cs", "Čeština", TextDirection.Ltr),
    LanguageDefinition("cy", "Cymraeg", TextDirection.Ltr),
    LanguageDefinition("da", "Dansk", TextDirection.Ltr),
    LanguageDefinition("de", "Deutsch", TextDirection.Ltr),
    LanguageDefinition("el", "Ελληνικά", TextDirection.Ltr),
    LanguageDefinition("es", "Español", TextDirection.Ltr),
    LanguageDefinition("es-MX", "Español (México)", TextDirection.Ltr),
    LanguageDefinition("et", "Eesti", TextDirection.Ltr),
    LanguageDefinition("eu", "Euskara", TextDirection.Ltr),
    LanguageDefinition("fa", "فارسی", TextDirection.Rtl),
    LanguageDefinition("fi", "Suomi", TextDirection.Ltr),
    LanguageDefinition("fil", "Filipino", TextDirection.Ltr),
    LanguageDefinition("fr", "Français", TextDirection.Ltr),
    LanguageDefinition("ga", "Gaeilge", TextDirection.Ltr),
    LanguageDefinition("gl", "Galego", TextDirection.Ltr),
    LanguageDefinition("gu", "ગુજરાતી", TextDirection.Ltr),
    LanguageDefinition("ha", "Hausa", TextDirection.Ltr),
    LanguageDefinition("he", "עברית", TextDirection.Rtl),
    LanguageDefinition("hi", "हिन्दी", TextDirection.Ltr),
    LanguageDefinition("hr", "Hrvatski", TextDirection.Ltr),
    LanguageDefinition("hu", "Magyar", TextDirection.Ltr),
    LanguageDefinition("hy", "Հայերեն", TextDirection.Ltr),
    LanguageDefinition("ig", "Igbo", TextDirection.Ltr),
    LanguageDefinition("id", "Bahasa Indonesia", TextDirection.Ltr),
    LanguageDefinition("is", "Íslenska", TextDirection.Ltr),
    LanguageDefinition("it", "Italiano", TextDirection.Ltr),
    LanguageDefinition("ja", "日本語", TextDirection.Ltr),
    LanguageDefinition("ka", "ქართული", TextDirection.Ltr),
    LanguageDefinition("kk", "Қазақша", TextDirection.Ltr),
    LanguageDefinition("km", "ខ្មែរ", TextDirection.Ltr),
    LanguageDefinition("kn", "ಕನ್ನಡ", TextDirection.Ltr),
    LanguageDefinition("ko", "한국어", TextDirection.Ltr),
    LanguageDefinition("ky", "Кыргызча", TextDirection.Ltr),
    LanguageDefinition("lo", "ລາວ", TextDirection.Ltr),
    LanguageDefinition("lt", "Lietuvių", TextDirection.Ltr),
    LanguageDefinition("lv", "Latviešu", TextDirection.Ltr),
    LanguageDefinition("mk", "Македонски", TextDirection.Ltr),
    LanguageDefinition("ml", "മലയാളം", TextDirection.Ltr),
    LanguageDefinition("mn", "Монгол", TextDirection.Ltr),
    LanguageDefinition("mr", "मराठी", TextDirection.Ltr),
    LanguageDefinition("ms", "Bahasa Melayu", TextDirection.Ltr),
    LanguageDefinition("mt", "Malti", TextDirection.Ltr),
    LanguageDefinition("my", "မြန်မာ", TextDirection.Ltr),
    LanguageDefinition("nb", "Norsk bokmål", TextDirection.Ltr),
    LanguageDefinition("ne", "नेपाली", TextDirection.Ltr),
    LanguageDefinition("nl", "Nederlands", TextDirection.Ltr),
    LanguageDefinition("pa", "ਪੰਜਾਬੀ", TextDirection.Ltr),
    LanguageDefinition("pl", "Polski", TextDirection.Ltr),
    LanguageDefinition("pt", "Português", TextDirection.Ltr),
    LanguageDefinition("ro", "Română", TextDirection.Ltr),
    LanguageDefinition("ru", "Русский", TextDirection.Ltr),
    LanguageDefinition("si", "සිංහල", TextDirection.Ltr),
    LanguageDefinition("sk", "Slovenčina", TextDirection.Ltr),
    LanguageDefinition("sl", "Slovenščina", TextDirection.Ltr),
    LanguageDefinition("sq", "Shqip", TextDirection.Ltr),
    LanguageDefinition("sr", "Српски", TextDirection.Ltr),
    LanguageDefinition("sv", "Svenska", TextDirection.Ltr),
    LanguageDefinition("sw", "Kiswahili", TextDirection.Ltr),
    LanguageDefinition("ta", "தமிழ்", TextDirection.Ltr),
    LanguageDefinition("te", "తెలుగు", TextDirection.Ltr),
    LanguageDefinition("th", "ไทย", TextDirection.Ltr),
    LanguageDefinition("tr", "Türkçe", TextDirection.Ltr),
    LanguageDefinition("uk", "Українська", TextDirection.Ltr),
    LanguageDefinition("ur", "اردو", TextDirection.Rtl),
    LanguageDefinition("uz", "Oʻzbek", TextDirection.Ltr),
    LanguageDefinition("vi", "Tiếng Việt", TextDirection.Ltr),
    LanguageDefinition("yo", "Yorùbá", TextDirection.Ltr),
    LanguageDefinition("zh", "中文", TextDirection.Ltr),
    LanguageDefinition("zh-TW", "繁體中文", TextDirection.Ltr),
    LanguageDefinition("zu", "isiZulu", TextDirection.Ltr),
  )

private val REGIONAL_CAMEL_EXPORT_REGEX = Regex("""^([a-z]{2,3})([A-Z][a-zA-Z]{1,3})$""")
private val LOCALE_CODE_REGEX = Regex("""^[a-z]{2,3}(-[A-Za-z]{2,4})?$""")

/**
 * Normalizes camelCase locale module export names (e.g. `zhTW` -> `zh-TW`, `esMX` -> `es-MX`)
 * and returns `null` if the resulting code is not a valid BCP-47-ish locale code.
 */
fun normalizeLocaleExportName(exportName: String): String? {
  val normalized =
    REGIONAL_CAMEL_EXPORT_REGEX.replace(exportName) { "${it.groupValues[1]}-${it.groupValues[2]}" }
  return if (LOCALE_CODE_REGEX.matches(normalized)) normalized else null
}

/** Lazy per-language loader for a companion locale bond. */
typealias PackageLocaleLoader = suspend (String) -> Map<String, String>?

/** Options for initializing [DefaultI18nController] (`@molecule/app-i18n-default`). */
data class DefaultI18nOptions(
  val primaryLocale: String = "en",
  val primaryUi: Map<String, String>,
  val primaryCommon: Map<String, String> = emptyMap(),
  val lazyLoadUi: suspend (String) -> Map<String, String> = { emptyMap() },
  val commonLoader: suspend (String) -> Map<String, String> = { emptyMap() },
  val packageLocales: List<Map<String, Any?>> = emptyList(),
  val packageLocaleLoaders: List<PackageLocaleLoader> = emptyList(),
  val supportedLocales: List<String>? = null,
  val storage: Storage? = null,
  val storageKey: String = "molecule-locale",
)

private fun asTranslationRecord(value: Any?): Map<String, String>? {
  if (value !is Map<*, *> || value.isEmpty()) return null
  val result = linkedMapOf<String, String>()
  for ((k, v) in value) {
    if (k !is String || v !is String) return null
    result[k] = v
  }
  return result
}

/**
 * Default i18n bundle loader and runtime controller (`@molecule/app-i18n-default`).
 * Enforces merge precedence: `common < eager packageLocales < lazy packageLocaleLoaders < app ui`.
 */
class DefaultI18nController(
  private val options: DefaultI18nOptions,
) {
  private val primaryLocale: String = options.primaryLocale
  private val offeredLanguages: MutableList<LanguageDefinition>
  private val catalogs = linkedMapOf<String, MutableMap<String, String>>()
  private val eagerPackageByLocale = linkedMapOf<String, MutableMap<String, String>>()
  private val loadedLocales = hashSetOf<String>()
  private val listeners = mutableListOf<(String) -> Unit>()
  private var activeLocale: String = primaryLocale

  init {
    require(LANGUAGE_DEFINITIONS.any { it.code == primaryLocale }) {
      "Invalid primary locale \"$primaryLocale\"."
    }
    val allowSet = options.supportedLocales?.let { (it + primaryLocale).toSet() }
    offeredLanguages =
      LANGUAGE_DEFINITIONS
        .filter { allowSet == null || it.code in allowSet }
        .toMutableList()

    val registeredCodes = offeredLanguages.map { it.code }.toSet()
    for (bond in options.packageLocales) {
      for ((exportName, candidate) in bond) {
        val code = normalizeLocaleExportName(exportName) ?: continue
        if (code !in registeredCodes) continue
        val record = asTranslationRecord(candidate) ?: continue
        eagerPackageByLocale.getOrPut(code) { linkedMapOf() }.putAll(record)
        catalogs.getOrPut(code) { linkedMapOf() }.putAll(record)
      }
    }

    val primaryMerged = linkedMapOf<String, String>()
    primaryMerged.putAll(options.primaryCommon)
    eagerPackageByLocale[primaryLocale]?.let { primaryMerged.putAll(it) }
    primaryMerged.putAll(options.primaryUi)
    catalogs[primaryLocale] = primaryMerged
    loadedLocales.add(primaryLocale)
  }

  fun getLocale(): String = activeLocale

  fun getDirection(): TextDirection = offeredLanguages.firstOrNull { it.code == activeLocale }?.direction ?: TextDirection.Ltr

  fun getLocales(): List<LanguageDefinition> = offeredLanguages.toList()

  fun addTranslations(
    code: String,
    entries: Map<String, String>,
  ) {
    catalogs.getOrPut(code) { linkedMapOf() }.putAll(entries)
  }

  fun removeLocale(code: String) {
    offeredLanguages.removeAll { it.code == code }
    catalogs.remove(code)
    loadedLocales.remove(code)
  }

  fun onLocaleChange(listener: (String) -> Unit): () -> Unit {
    if (listener !in listeners) listeners.add(listener)
    return { listeners.remove(listener) }
  }

  private suspend fun loadCompanionPackages(code: String): Map<String, String> {
    if (options.packageLocaleLoaders.isEmpty()) return emptyMap()
    val merged = linkedMapOf<String, String>()
    for (loader in options.packageLocaleLoaders) {
      try {
        loader(code)?.let { merged.putAll(it) }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        // One failing companion bond must not break locale switching.
      }
    }
    return merged
  }

  /** Hydrates lazy companion bundles for the primary locale while preserving app UI override precedence. */
  suspend fun hydratePrimaryLocale() {
    val common = if (options.primaryCommon.isEmpty()) options.commonLoader(primaryLocale) else options.primaryCommon
    val lazyPackages = loadCompanionPackages(primaryLocale)
    val merged = linkedMapOf<String, String>()
    merged.putAll(common)
    eagerPackageByLocale[primaryLocale]?.let { merged.putAll(it) }
    merged.putAll(lazyPackages)
    merged.putAll(options.primaryUi)
    catalogs[primaryLocale] = merged
  }

  /** Switches the active locale, lazily loading common + companion + app UI bundles in precedence order. */
  suspend fun setLocale(code: String) {
    require(offeredLanguages.any { it.code == code }) { "Locale \"$code\" is not registered." }
    if (code !in loadedLocales) {
      val common = options.commonLoader(code)
      val lazyPackages = loadCompanionPackages(code)
      val ui = options.lazyLoadUi(code)
      val merged = linkedMapOf<String, String>()
      merged.putAll(common)
      eagerPackageByLocale[code]?.let { merged.putAll(it) }
      merged.putAll(lazyPackages)
      merged.putAll(ui)
      catalogs[code] = merged
      loadedLocales.add(code)
    }
    if (activeLocale != code) {
      activeLocale = code
      options.storage?.put(options.storageKey, code)
      listeners.toList().forEach { it(code) }
    }
  }

  /** Restores a previously persisted locale from [DefaultI18nOptions.storage], if still registered. */
  suspend fun restoreSavedLocale(): Boolean {
    val saved = options.storage?.get(options.storageKey) ?: return false
    if (saved == activeLocale || offeredLanguages.none { it.code == saved }) return false
    return try {
      setLocale(saved)
      true
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      false
    }
  }

  /** Probes non-primary locales via `lazyLoadUi` and removes any returning empty or throwing. */
  suspend fun pruneUnsupportedLocales() {
    val candidates = offeredLanguages.map { it.code }.filter { it != primaryLocale }
    for (code in candidates) {
      val supported =
        try {
          options.lazyLoadUi(code).isNotEmpty()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          false
        }
      if (!supported) {
        if (activeLocale == code) {
          setLocale(primaryLocale)
        }
        removeLocale(code)
      }
    }
  }

  /** Translates [key] with `{{var}}` interpolation, falling back to primary locale then [fallback]. */
  fun translate(
    key: String,
    fallback: String = key,
    values: Map<String, String> = emptyMap(),
  ): String {
    val template = catalogs[activeLocale]?.get(key) ?: catalogs[primaryLocale]?.get(key) ?: fallback
    if (values.isEmpty()) return template
    return Regex("""\{\{(.*?)\}\}""").replace(template) { m -> values[m.groupValues[1]] ?: m.value }
  }
}

/** Interactive Compose locale switcher UI (`@molecule/app-i18n-default-{angular,react,solid,svelte,vue}`). */
@Composable
fun MoleculeLocaleSwitcher(
  locales: List<LanguageDefinition>,
  currentLocale: String,
  onSelectLocale: (String) -> Unit,
  modifier: Modifier = Modifier,
  label: String? = null,
) {
  var expanded by remember { mutableStateOf(false) }
  val active = locales.firstOrNull { it.code == currentLocale }
  val buttonText = active?.name ?: currentLocale
  val ariaLabel = label ?: t("i18n.localeSwitcher.aria", "Select language")

  Box(modifier) {
    TextButton(
      onClick = { expanded = true },
      enabled = locales.isNotEmpty(),
      modifier = Modifier.semantics { contentDescription = ariaLabel },
    ) {
      Text(buttonText)
    }
    DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
      for (lang in locales) {
        val itemLabel =
          if (lang.direction == TextDirection.Rtl) "${lang.name} (${lang.code}, RTL)" else "${lang.name} (${lang.code})"
        DropdownMenuItem(
          text = { Text(itemLabel) },
          onClick = {
            expanded = false
            onSelectLocale(lang.code)
          },
        )
      }
    }
  }
}

// ============================================================================
// 2. @molecule/app-margin-notes-html
// ============================================================================

/** Mobile panel trigger mode for an HTML margin note kind. */
enum class HtmlMarginNotePanelMode(
  val wire: String,
) {
  Follow("follow"),
  Tap("tap"),
}

/** One prose block in `@molecule/app-margin-notes-html`. */
data class HtmlMarginNotesBlock(
  val id: String,
  val html: String,
  val noteIds: List<String> = emptyList(),
  val marked: Boolean = false,
)

/** One margin note entry in `@molecule/app-margin-notes-html`. */
data class HtmlMarginNote(
  val id: String,
  val kind: String,
  val label: String? = null,
  val html: String,
)

/** Switchable margin note kind metadata in `@molecule/app-margin-notes-html`. */
data class HtmlMarginNoteKind(
  val id: String,
  val label: String,
  val defaultOn: Boolean = true,
  val panel: HtmlMarginNotePanelMode = HtmlMarginNotePanelMode.Follow,
  val accent: String? = null,
)

/** Grouped layout row pairing prose blocks with their first-placed margin notes. */
data class HtmlMarginNotesRow(
  val id: String,
  val blocks: List<HtmlMarginNotesBlock>,
  val notes: List<HtmlMarginNote>,
  val noteIds: List<String>,
)

/** Options passed to [renderHtmlMarginNotes]. */
data class RenderMarginNotesOptions(
  val blocks: List<HtmlMarginNotesBlock>,
  val notes: List<HtmlMarginNote> = emptyList(),
  val kinds: List<HtmlMarginNoteKind> = emptyList(),
  val markLabel: String? = null,
  val id: String = "margin-notes",
)

/** Rendered HTML output returned by [renderHtmlMarginNotes]. */
data class RenderedMarginNotes(
  val html: String,
  val switchesHtml: String,
  val hasNotes: Boolean,
)

/** Extracted anchor metadata linking a rendered prose block to its margin note IDs. */
data class MarginNoteAnchor(
  val blockId: String,
  val noteIds: List<String>,
  val marked: Boolean,
)

/** Escapes plain text for safe inclusion in HTML text nodes and double/single-quoted attributes. */
fun escapeHtml(s: String): String =
  buildString(s.length) {
    for (ch in s) {
      when (ch) {
        '&' -> append("&amp;")
        '<' -> append("&lt;")
        '>' -> append("&gt;")
        '"' -> append("&quot;")
        '\'' -> append("&#39;")
        else -> append(ch)
      }
    }
  }

private val DANGEROUS_BLOCK_TAG_REGEX =
  Regex("""<(script|style|iframe|object|embed|form)\b[^>]*>[\s\S]*?</\1\s*>""", RegexOption.IGNORE_CASE)
private val DANGEROUS_SELF_CLOSING_REGEX =
  Regex("""<(script|style|iframe|object|embed|meta|link|base)\b[^>]*/?>""", RegexOption.IGNORE_CASE)
private val EVENT_HANDLER_ATTR_REGEX =
  Regex("""\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""", RegexOption.IGNORE_CASE)
private val DANGEROUS_URL_ATTR_REGEX =
  Regex(
    """\s+(href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text/html)[^']*'|(?:javascript|vbscript):[^\s>]+)""",
    RegexOption.IGNORE_CASE,
  )

/** Strips dangerous tags, inline event handlers, and unsafe URL schemes from margin-note HTML. */
fun sanitizeMarginNoteHtml(html: String): String =
  html
    .replace(DANGEROUS_BLOCK_TAG_REGEX, "")
    .replace(DANGEROUS_SELF_CLOSING_REGEX, "")
    .replace(EVENT_HANDLER_ATTR_REGEX, "")
    .replace(DANGEROUS_URL_ATTR_REGEX, "")

/**
 * Merges consecutive blocks' notes having identical `(kind, label, html.trim())` so each act of
 * writing points to the first block's note ID; an intervening block without it breaks the chain.
 */
fun mergeRepeatedMarginNotes(
  blocks: List<HtmlMarginNotesBlock>,
  notes: List<HtmlMarginNote> = emptyList(),
): List<HtmlMarginNotesBlock> {
  val byId = notes.associateBy { it.id }
  var previous = mapOf<String, String>()
  return blocks.map { block ->
    val current = mutableMapOf<String, String>()
    var changed = false
    val mappedIds =
      block.noteIds.map { id ->
        val note = byId[id] ?: return@map id
        val contentKey = "${note.kind}\u0000${note.label.orEmpty()}\u0000${note.html.trim()}"
        val use = previous[contentKey] ?: id
        if (use != id) changed = true
        if (contentKey !in current) current[contentKey] = use
        use
      }
    previous = current
    if (changed) block.copy(noteIds = mappedIds.distinct()) else block
  }
}

/**
 * Groups blocks into layout rows and places each note once (`@molecule/app-margin-notes-html`).
 * Notes whose kind uses [HtmlMarginNotePanelMode.Tap] never extend a row past their block.
 */
fun buildHtmlMarginNoteRows(
  blocks: List<HtmlMarginNotesBlock>,
  notes: List<HtmlMarginNote> = emptyList(),
  kinds: List<HtmlMarginNoteKind> = emptyList(),
): List<HtmlMarginNotesRow> {
  val mergedBlocks = mergeRepeatedMarginNotes(blocks, notes)
  val byId = notes.associateBy { it.id }
  val paragraphKinds = kinds.filter { it.panel == HtmlMarginNotePanelMode.Tap }.map { it.id }.toSet()

  fun extendsRow(id: String): Boolean = byId[id]?.kind !in paragraphKinds

  fun knownIds(ids: List<String>): List<String> = ids.distinct().filter { it in byId }

  fun sortedKey(ids: List<String>): String = ids.sorted().joinToString("\u0000")

  val rows = mutableListOf<HtmlMarginNotesRow>()
  val placed = hashSetOf<String>()
  var currentId: String? = null
  val currentBlocks = mutableListOf<HtmlMarginNotesBlock>()
  val currentNotes = mutableListOf<HtmlMarginNote>()
  val currentNoteIds = mutableListOf<String>()
  var currentKey = ""
  var opening = emptyList<String>()

  fun flush() {
    val rowId = currentId ?: return
    rows.add(
      HtmlMarginNotesRow(
        id = rowId,
        blocks = currentBlocks.toList(),
        notes = currentNotes.toList(),
        noteIds = currentNoteIds.toList(),
      ),
    )
    currentId = null
    currentBlocks.clear()
    currentNotes.clear()
    currentNoteIds.clear()
  }

  for (block in mergedBlocks) {
    val ids = knownIds(block.noteIds)
    val k = sortedKey(ids)
    val stillCovered = currentId != null && ids.any { it in opening && extendsRow(it) }
    if (currentId != null && (k == currentKey || stillCovered)) {
      currentBlocks.add(block)
      for (id in ids) {
        if (id !in currentNoteIds) currentNoteIds.add(id)
        if (placed.add(id)) {
          byId[id]?.let { currentNotes.add(it) }
        }
      }
      continue
    }
    flush()
    currentId = block.id
    currentBlocks.add(block)
    currentNoteIds.addAll(ids)
    currentKey = k
    opening = ids
    for (id in ids) {
      if (placed.add(id)) {
        byId[id]?.let { currentNotes.add(it) }
      }
    }
  }
  flush()
  return rows
}

/** Returns IDs of note kinds whose `defaultOn` is true. */
fun defaultShownMarginNoteKinds(kinds: List<HtmlMarginNoteKind>): List<String> = kinds.filter { it.defaultOn }.map { it.id }

private fun accentOfKind(
  kinds: List<HtmlMarginNoteKind>,
  kindId: String,
): String {
  val idx = kinds.indexOfFirst { it.id == kindId }
  val explicit = kinds.getOrNull(idx)?.accent
  if (!explicit.isNullOrBlank()) return explicit
  return "var(--mn-accent-${if (idx >= 0) idx + 1 else 1})"
}

/** Renders long-form prose and margin notes into semantic, XSS-safe HTML (`@molecule/app-margin-notes-html`). */
fun renderHtmlMarginNotes(
  options: RenderMarginNotesOptions,
  sanitize: Boolean = true,
  translate: ((key: String, fallback: String) -> String)? = null,
): RenderedMarginNotes {
  fun tr(
    key: String,
    fallback: String,
  ): String = translate?.invoke(key, fallback) ?: fallback

  val cleanNotes =
    if (sanitize) {
      options.notes.map { it.copy(html = sanitizeMarginNoteHtml(it.html)) }
    } else {
      options.notes
    }
  val cleanBlocks =
    if (sanitize) {
      options.blocks.map { it.copy(html = sanitizeMarginNoteHtml(it.html)) }
    } else {
      options.blocks
    }
  val rows = buildHtmlMarginNoteRows(cleanBlocks, cleanNotes, options.kinds)
  val hasNotes = rows.any { it.notes.isNotEmpty() }
  val shown = defaultShownMarginNoteKinds(options.kinds)
  val switchable = options.kinds.map { it.id }.toSet()
  val tapOnly =
    options.kinds
      .filter { it.panel == HtmlMarginNotePanelMode.Tap }
      .map { it.id }
      .toSet()
  val rootId = escapeHtml(options.id)
  val knownNoteIds = cleanNotes.map { it.id }.toSet()

  fun isShown(note: HtmlMarginNote): Boolean = note.kind !in switchable || note.kind in shown

  fun renderSwitches(placement: String): String {
    if (options.kinds.isEmpty()) return ""
    val groupLabel = escapeHtml(tr("marginNotes.aria.toggles", "Show or hide notes"))
    val items =
      options.kinds.joinToString("") { kind ->
        val on = kind.id in shown
        val k = escapeHtml(kind.id)
        val accent = escapeHtml(accentOfKind(options.kinds, kind.id))
        "<button type=\"button\" role=\"switch\" aria-checked=\"$on\" data-mn-switch data-mn-kind=\"$k\"" +
          " data-mn-for=\"$rootId\" data-mol-id=\"margin-notes-switch-$placement-$k\"" +
          " style=\"--mn-note-accent: $accent\">" +
          "<span data-mn-track aria-hidden=\"true\"><span data-mn-knob></span></span>" +
          "<span data-mn-switch-label>${escapeHtml(kind.label)}</span></button>"
      }
    return "<div role=\"group\" aria-label=\"$groupLabel\" data-mn-switches=\"$placement\"" +
      " data-mn-for=\"$rootId\" data-mol-id=\"margin-notes-switches-$placement\">$items</div>"
  }

  fun renderNote(
    note: HtmlMarginNote,
    where: String,
    hidden: Boolean,
  ): String {
    val labelHtml = note.label?.let { "<p data-mn-note-label>${escapeHtml(it)}</p>" }.orEmpty()
    val tabAttr = if (where == "gutter") " tabindex=\"0\"" else ""
    val hiddenAttr = if (hidden) " hidden" else ""
    val accent = escapeHtml(accentOfKind(options.kinds, note.kind))
    return "<aside data-mn-note=\"${escapeHtml(note.id)}\" data-mn-kind=\"${escapeHtml(note.kind)}\" data-mn-where=\"$where\"" +
      "$tabAttr$hiddenAttr data-mol-id=\"margin-note-$where-${escapeHtml(note.id)}\"" +
      " style=\"--mn-note-accent: $accent\">$labelHtml<div data-mn-note-body>${note.html}</div></aside>"
  }

  val markLabel = options.markLabel
  val markAttrs =
    if (!markLabel.isNullOrBlank()) {
      " role=\"img\" aria-label=\"${escapeHtml(markLabel)}\""
    } else {
      " aria-hidden=\"true\""
    }

  val rowsHtml =
    rows.joinToString("") { row ->
      val blocksHtml =
        row.blocks.joinToString("") { block ->
          val ids = block.noteIds.filter { it in knownNoteIds }
          val interactive = ids.isNotEmpty()
          val mark =
            if (block.marked) {
              "<span data-mn-mark$markAttrs data-mol-id=\"margin-notes-mark-${escapeHtml(block.id)}\"></span>"
            } else {
              ""
            }
          val notesAttr = if (interactive) " data-mn-notes=\"${escapeHtml(ids.joinToString(" "))}\" tabindex=\"0\"" else ""
          val markedAttr = if (block.marked) " data-mn-marked" else ""
          "<div data-mn-block=\"${escapeHtml(block.id)}\"$notesAttr$markedAttr" +
            " data-mol-id=\"margin-notes-block-${escapeHtml(block.id)}\">$mark${block.html}</div>"
        }
      val gutter =
        if (hasNotes) {
          val notesAria = escapeHtml(tr("marginNotes.aria.notes", "Notes"))
          val gutterNotes = row.notes.joinToString("") { n -> renderNote(n, "gutter", !isShown(n)) }
          "<div data-mn-gutter role=\"complementary\" aria-label=\"$notesAria\"><div data-mn-sticky>$gutterNotes</div></div>"
        } else {
          ""
        }
      "<div data-mn-row=\"${escapeHtml(row.id)}\" data-mn-row-notes=\"${escapeHtml(row.noteIds.joinToString(" "))}\"" +
        " data-mol-id=\"margin-notes-row-${escapeHtml(row.id)}\"><div data-mn-prose>$blocksHtml</div>$gutter</div>"
    }

  val barHtml =
    if (hasNotes) {
      val firstIds = rows.firstOrNull()?.noteIds.orEmpty()
      val byId = cleanNotes.associateBy { it.id }
      val initialPanelIds =
        firstIds
          .filter { nid ->
            val n = byId[nid]
            n != null && isShown(n) && (n.kind !in tapOnly || n.kind in shown)
          }.toSet()
      val panelNotes = cleanNotes.joinToString("") { n -> renderNote(n, "panel", n.id !in initialPanelIds) }
      val panelAria = escapeHtml(tr("marginNotes.aria.panel", "Notes for this section"))
      val dismiss = escapeHtml(tr("marginNotes.dismiss", "Hide notes"))
      val openAttr = if (initialPanelIds.isNotEmpty()) " data-mn-open" else ""
      "<div data-mn-bar data-mol-id=\"margin-notes-bar\">" +
        "<div data-mn-panel role=\"region\" aria-live=\"polite\" aria-label=\"$panelAria\"$openAttr data-mol-id=\"margin-notes-panel\">" +
        "$panelNotes<button type=\"button\" data-mn-dismiss hidden data-mol-id=\"margin-notes-dismiss\">$dismiss</button></div>" +
        "${renderSwitches("bar")}</div>"
    } else {
      ""
    }

  val hasNotesAttr = if (hasNotes) " data-mn-has-notes" else ""
  val kindsAttr = escapeHtml(options.kinds.joinToString(" ") { it.id })
  val tapKindsAttr = escapeHtml(tapOnly.joinToString(" "))
  val html =
    "<div data-mn-root id=\"$rootId\"$hasNotesAttr data-mn-kinds=\"$kindsAttr\"" +
      " data-mn-tap-kinds=\"$tapKindsAttr\" data-mol-id=\"margin-notes\">" +
      "<div data-mn-rows>$rowsHtml</div>$barHtml</div>"

  return RenderedMarginNotes(
    html = html,
    switchesHtml = if (hasNotes) renderSwitches("side") else "",
    hasNotes = hasNotes,
  )
}

private val BLOCK_OPEN_TAG_REGEX =
  Regex("""<div\s+data-mn-block(?:="([^"]*)")?(?=[\s>])([^>]*)>""", RegexOption.IGNORE_CASE)
private val ID_ATTR_REGEX = Regex("""\bid="([^"]*)"""")
private val NOTES_ATTR_REGEX = Regex("""\bdata-mn-notes="([^"]*)"""")

/** Extracts [MarginNoteAnchor] entries from rendered margin-notes HTML. */
fun extractMarginNoteAnchors(renderedHtml: String): List<MarginNoteAnchor> =
  BLOCK_OPEN_TAG_REGEX
    .findAll(renderedHtml)
    .mapNotNull { match ->
      val blockAttrId = match.groupValues[1].takeIf { it.isNotEmpty() }
      val attrs = match.groupValues[2]
      val blockId =
        blockAttrId ?: ID_ATTR_REGEX.find(attrs)?.groupValues?.get(1) ?: return@mapNotNull null
      val noteIds =
        NOTES_ATTR_REGEX
          .find(attrs)
          ?.groupValues
          ?.get(1)
          ?.split(Regex("""\s+"""))
          ?.filter { it.isNotEmpty() }
          .orEmpty()
      MarginNoteAnchor(
        blockId = blockId,
        noteIds = noteIds,
        marked = "data-mn-marked" in attrs,
      )
    }.toList()

/** Injects XSS-safe `data-mn-notes` attributes onto matching `id="..."` elements in prose HTML. */
fun injectMarginNoteAnnotations(
  proseHtml: String,
  annotations: Map<String, List<String>>,
): String {
  var output = sanitizeMarginNoteHtml(proseHtml)
  for ((elementId, noteIds) in annotations) {
    val cleanIds = noteIds.map { it.trim() }.filter { it.isNotEmpty() }
    if (cleanIds.isEmpty()) continue
    val escapedId = escapeRegexLiteral(escapeHtml(elementId))
    val escapedNotes = escapeHtml(cleanIds.joinToString(" "))
    val targetRegex = Regex("""(<[a-z][a-z0-9]*\b[^>]*\bid="$escapedId"[^>]*)(>)""", RegexOption.IGNORE_CASE)
    output =
      targetRegex.replace(output) { m ->
        val prefix = m.groupValues[1]
        if ("data-mn-notes=" in prefix) {
          m.value
        } else {
          "$prefix data-mn-notes=\"$escapedNotes\" tabindex=\"0\">"
        }
      }
  }
  return output
}

/** Stylesheet for `@molecule/app-margin-notes-html` using `data-mn-*` attributes and `--mn-*` tokens. */
const val MARGIN_NOTES_CSS: String =
  """:where(:root) {
  --mn-measure: 36rem;
  --mn-gutter: 18rem;
  --mn-gap: 2.5rem;
  --mn-prose-size: 1.25rem;
  --mn-prose-size-phone: 1.125rem;
  --mn-line-height: 1.6;
  --mn-note-scale: 0.75;
  --mn-panel-scale: 0.8;
  --mn-accent-1: #2563eb;
  --mn-accent-2: #b45309;
  --mn-accent-3: #047857;
  --mn-sticky-top: 1rem;
  --mn-surface: Canvas;
}
@media (prefers-color-scheme: dark) {
  :where(:root) { --mn-accent-1: #60a5fa; --mn-accent-2: #f59e0b; --mn-accent-3: #34d399; }
}
[data-mn-gutter] { display: none; }
[data-mn-note][hidden] { display: none !important; }
@media (min-width: 768px) {
  [data-mn-root][data-mn-has-notes] [data-mn-row] {
    display: grid;
    grid-template-columns: minmax(0, var(--mn-measure)) var(--mn-gutter);
    column-gap: var(--mn-gap);
  }
  [data-mn-gutter] { display: block; }
  [data-mn-switches="side"] { display: flex; }
  [data-mn-bar] { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  [data-mn-panel], [data-mn-knob], [data-mn-track], [data-mn-note], [data-mn-block] { transition: none; }
}"""

/** Wraps [MARGIN_NOTES_CSS] in an inline `<style data-mn-style>` tag. */
fun marginNotesStyleTag(): String = "<style data-mn-style>$MARGIN_NOTES_CSS</style>"

// ============================================================================
// 3. @molecule/app-pwa-default
// ============================================================================

/** Icon entry in a Web App Manifest. */
data class PwaIcon(
  val src: String,
  val sizes: String,
  val type: String = "image/svg+xml",
  val purpose: String? = null,
)

/** Standard 3-icon set used by Molecule PWA manifests. */
fun defaultPwaIcons(): List<PwaIcon> =
  listOf(
    PwaIcon(src = "/icons/icon-192.svg", sizes = "192x192", type = "image/svg+xml"),
    PwaIcon(src = "/icons/icon-512.svg", sizes = "512x512", type = "image/svg+xml"),
    PwaIcon(src = "/icons/icon-512.svg", sizes = "512x512", type = "image/svg+xml", purpose = "maskable"),
  )

/** Web App Manifest specification (`@molecule/app-pwa-default`). */
data class PwaManifest(
  val name: String,
  val shortName: String = name,
  val description: String = "",
  val themeColor: String = "#000000",
  val backgroundColor: String = "#ffffff",
  val display: String = "standalone",
  val startUrl: String = "/",
  val scope: String = "/",
  val icons: List<PwaIcon> = defaultPwaIcons(),
)

/** Serializes a [PwaManifest] into standard `manifest.webmanifest` JSON. */
fun generatePwaManifestJson(manifest: PwaManifest): String {
  val json =
    buildJsonObject {
      put("name", manifest.name)
      put("short_name", manifest.shortName)
      put("description", manifest.description)
      put("theme_color", manifest.themeColor)
      put("background_color", manifest.backgroundColor)
      put("display", manifest.display)
      put("start_url", manifest.startUrl)
      put("scope", manifest.scope)
      put(
        "icons",
        buildJsonArray {
          for (icon in manifest.icons) {
            add(
              buildJsonObject {
                put("src", icon.src)
                put("sizes", icon.sizes)
                put("type", icon.type)
                icon.purpose?.let { put("purpose", it) }
              },
            )
          }
        },
      )
    }
  return json.toString()
}

/** User choice outcome from an app install prompt. */
enum class PwaInstallOutcome(
  val wire: String,
) {
  Accepted("accepted"),
  Dismissed("dismissed"),
  Unavailable("unavailable"),
}

/** Controller managing deferred PWA install prompts (`beforeinstallprompt` / `appinstalled`). */
class PwaInstallController {
  private var deferredPrompt: (suspend () -> PwaInstallOutcome)? = null
  private var installed: Boolean = false
  private val listeners = mutableListOf<(Boolean) -> Unit>()

  fun canInstall(): Boolean = deferredPrompt != null && !installed

  fun isInstalled(): Boolean = installed

  fun captureBeforeInstallPrompt(promptHandler: suspend () -> PwaInstallOutcome) {
    if (installed) return
    deferredPrompt = promptHandler
    listeners.toList().forEach { it(true) }
  }

  suspend fun promptInstall(): PwaInstallOutcome {
    val handler = deferredPrompt ?: return PwaInstallOutcome.Unavailable
    deferredPrompt = null
    val outcome = handler()
    if (outcome == PwaInstallOutcome.Accepted) {
      installed = true
    }
    listeners.toList().forEach { it(false) }
    return outcome
  }

  fun markInstalled() {
    installed = true
    deferredPrompt = null
    listeners.toList().forEach { it(false) }
  }

  fun onAvailabilityChange(listener: (Boolean) -> Unit): () -> Unit {
    if (listener !in listeners) listeners.add(listener)
    return { listeners.remove(listener) }
  }
}

/** State of the PWA update notification banner. */
data class PwaUpdateBannerState(
  val visible: Boolean = false,
  val busy: Boolean = false,
  val title: String = "",
  val summaryText: String? = null,
  val summaryCompact: String? = null,
) {
  /** Selects full or compact summary line based on measured overflow (`scrollWidth > clientWidth`). */
  fun displayedSummary(
    availableWidth: Int,
    fullTextWidth: Int,
  ): String? {
    val full = summaryText ?: return null
    return if (fullTextWidth > availableWidth && summaryCompact != null) summaryCompact else full
  }
}

/**
 * PWA registration and update lifecycle controller (`@molecule/app-pwa-default`).
 * Mirrors `registerPWA()` invariants: skips DEV / iframe / duplicate registration, suppresses
 * first-visit `clientsClaim` reload, guards against duplicate reloads, notifies `WINDOW_FOCUSED`,
 * and recovers from fatal errors when an update is pending.
 */
class DefaultPwaController(
  val isDev: Boolean = false,
  val isInIframe: Boolean = false,
  hasInitialController: Boolean = false,
  private val onRegisterSw: () -> Unit = {},
  private val onSkipWaiting: () -> Unit = {},
  private val onPostFocusMessage: () -> Unit = {},
  private val onUnregisterAndReload: () -> Unit = {},
  private val onReload: () -> Unit = {},
) {
  private var registered: Boolean = false
  private var hadController: Boolean = hasInitialController
  private var reloading: Boolean = false
  private var bannerState: PwaUpdateBannerState = PwaUpdateBannerState()

  fun isRegistered(): Boolean = registered

  fun bannerState(): PwaUpdateBannerState = bannerState

  /** Idempotently registers the PWA; no-ops in DEV mode or inside an iframe. */
  fun register(): Boolean {
    if (isDev || isInIframe || registered) return false
    registered = true
    onRegisterSw()
    return true
  }

  /** Handles `controllerchange`: ignores first-visit claim; reloads at most once on real updates. */
  fun onControllerChange() {
    if (!registered) return
    if (!hadController) {
      hadController = true
      return
    }
    if (reloading) return
    reloading = true
    onReload()
  }

  /** Opens the update banner (idempotent while already visible) and optionally attaches update summary. */
  fun onNeedRefresh(
    summary: UpdateSummary? = null,
    title: String = "A new version is available.",
  ) {
    if (!registered) return
    if (!bannerState.visible) {
      bannerState =
        PwaUpdateBannerState(
          visible = true,
          busy = false,
          title = title,
          summaryText = summary?.text,
          summaryCompact = summary?.compact,
        )
    } else if (summary != null) {
      bannerState = bannerState.copy(summaryText = summary.text, summaryCompact = summary.compact)
    }
  }

  /** Marks the banner busy and requests the waiting service worker to skip waiting. */
  fun confirmUpdate(updatingTitle: String = "Updating...") {
    if (!bannerState.visible || bannerState.busy) return
    bannerState = bannerState.copy(busy = true, title = updatingTitle)
    onSkipWaiting()
  }

  /** Notifies an active service worker controller when the window regains focus. */
  fun onWindowFocus() {
    if (registered && hadController) {
      onPostFocusMessage()
    }
  }

  /** Recovers from fatal runtime errors when controlled and an updated worker is installing or waiting. */
  fun onFatalError(hasPendingWorker: Boolean) {
    if (registered && hadController && hasPendingWorker) {
      onUnregisterAndReload()
    }
  }
}

// ============================================================================
// 4. @molecule/app-service-worker-default
// ============================================================================

/** Common web image extensions matched by the default service worker image cache. */
val DEFAULT_SW_IMAGE_EXTENSIONS: List<String> =
  listOf("png", "jpg", "jpeg", "webp", "avif", "gif", "svg", "ico")

/** Workbox-compatible service worker caching strategies. */
enum class SwCacheStrategy(
  val wire: String,
) {
  CacheFirst("CacheFirst"),
  CacheOnly("CacheOnly"),
  NetworkFirst("NetworkFirst"),
  NetworkOnly("NetworkOnly"),
  StaleWhileRevalidate("StaleWhileRevalidate"),
}

/** One entry in a service worker precache manifest (`__WB_MANIFEST`). */
data class SwPrecacheEntry(
  val url: String,
  val revision: String? = null,
)

/** Options for [DefaultServiceWorkerController] (`@molecule/app-service-worker-default`). */
data class DefaultServiceWorkerOptions(
  val scope: String = "https://localhost/",
  val origin: String = "https://localhost",
  val navigationFallback: String? = null,
  val imageExtensions: List<String> = DEFAULT_SW_IMAGE_EXTENSIONS,
  val imageCacheMaxEntries: Int = 50,
)

/** Incoming fetch request descriptor evaluated by [DefaultServiceWorkerController.matchRequest]. */
data class SwFetchRequest(
  val url: String,
  val origin: String,
  val pathname: String,
  val mode: String = "cors",
)

/** Route resolution result from [DefaultServiceWorkerController.matchRequest]. */
data class SwRouteMatch(
  val handlerType: String,
  val strategy: SwCacheStrategy? = null,
  val cacheName: String? = null,
  val fallbackUrl: String? = null,
  val maxEntries: Int? = null,
)

/** Resolves a base-path-aware `index.html` navigation fallback from a service worker scope URL. */
fun resolveSwNavigationFallback(scope: String?): String {
  if (scope.isNullOrBlank()) return "/index.html"
  val schemeIdx = scope.indexOf("://")
  if (schemeIdx < 0) return "/index.html"
  val pathStart = scope.indexOf('/', schemeIdx + 3)
  if (pathStart < 0) return "/index.html"
  val rawPath = scope.substring(pathStart).substringBefore('?').substringBefore('#')
  val baseDir = if (rawPath.endsWith("/")) rawPath else rawPath.substringBeforeLast('/') + "/"
  return "${baseDir}index.html"
}

private val SW_FILE_EXT_REGEX = Regex("""/[^/?]+\.[^/]+$""")

/**
 * Default service worker routing, precache, image caching, and message lifecycle controller
 * (`@molecule/app-service-worker-default`).
 */
class DefaultServiceWorkerController(
  val manifest: List<SwPrecacheEntry>,
  val options: DefaultServiceWorkerOptions = DefaultServiceWorkerOptions(),
) {
  val clientsClaimed: Boolean = true
  val navigationFallback: String = options.navigationFallback ?: resolveSwNavigationFallback(options.scope)
  val precacheUrls: Set<String> = manifest.map { it.url }.toSet()
  private val imageExtRegex: Regex =
    Regex("""\.(?:${options.imageExtensions.joinToString("|") { escapeRegexLiteral(it) }})$""", RegexOption.IGNORE_CASE)
  private var skipWaitingCalls: Int = 0

  fun skipWaitingCount(): Int = skipWaitingCalls

  /** Resolves how the default service worker handles [request], or `null` for network pass-through. */
  fun matchRequest(request: SwFetchRequest): SwRouteMatch? {
    if (request.pathname in precacheUrls || request.url in precacheUrls) {
      return SwRouteMatch(
        handlerType = "precache",
        strategy = SwCacheStrategy.CacheFirst,
        cacheName = "precache",
      )
    }
    if (request.mode == "navigate") {
      if (!request.pathname.startsWith("/_") && !SW_FILE_EXT_REGEX.containsMatchIn(request.pathname)) {
        return SwRouteMatch(
          handlerType = "navigation-fallback",
          fallbackUrl = navigationFallback,
        )
      }
      return null
    }
    if (request.origin == options.origin && imageExtRegex.containsMatchIn(request.pathname)) {
      return SwRouteMatch(
        handlerType = "runtime-image",
        strategy = SwCacheStrategy.StaleWhileRevalidate,
        cacheName = "images",
        maxEntries = options.imageCacheMaxEntries,
      )
    }
    return null
  }

  /** Handles incoming client messages (`SKIP_WAITING`). Returns `true` when handled. */
  fun handleMessage(type: String): Boolean {
    if (type == "SKIP_WAITING") {
      skipWaitingCalls++
      return true
    }
    return false
  }
}

// ============================================================================
// 5. @molecule/app-vite-config-default
// ============================================================================

/** Public filename emitted for the Molecule push service worker extension. */
const val PUSH_SW_FILENAME: String = "push-sw.js"

/** Default Workbox max file size for precaching (10 MiB). */
const val DEFAULT_MAX_PRECACHE_BYTES: Int = 10 * 1024 * 1024

/** The 14 framework runtime packages deduped by `@molecule/app-vite-config-default`. */
val FRAMEWORK_RUNTIME_PACKAGES: List<String> =
  listOf(
    "react",
    "react-dom",
    "react-router",
    "react-router-dom",
    "vue",
    "vue-router",
    "svelte",
    "solid-js",
    "@solidjs/router",
    "@angular/core",
    "@angular/common",
    "@angular/router",
    "@angular/platform-browser",
    "rxjs",
  )

/** App branding strings used in the generated PWA manifest (`@molecule/app-vite-config-default`). */
data class ViteConfigBranding(
  val appName: String,
  val appDescription: String,
  val brandColor: String,
)

/** HTTP/WebSocket proxy target rule for Vite dev & preview servers. */
data class ViteProxyRule(
  val target: String,
  val changeOrigin: Boolean,
  val ws: Boolean = false,
)

/** Serializable Workbox runtime-caching rule declared by a package or app. */
data class VitePwaRuntimeCachingRule(
  val urlPattern: String,
  val handler: SwCacheStrategy,
  val cacheName: String? = null,
)

/** Environment inputs driving Vite config generation (sandbox vs standalone). */
data class ViteConfigEnv(
  val inMoleculeSandbox: Boolean = false,
  val viteHost: String? = null,
  val vitePort: Int = 3000,
  val vitePreviewPort: Int = 4173,
  val apiPort: Int = 4000,
  val viteApiUrl: String? = null,
  val viteAllowedHosts: String? = null,
  val viteWatchPolling: String? = null,
  val viteCacheDir: String? = null,
  val viteOpen: Boolean = true,
  val browserEnv: String? = null,
)

/** Builder options for [createDefaultViteConfig] and [createFrameworkViteConfig]. */
data class ViteConfigOptions(
  val frameworkPlugins: List<String> = listOf("react", "tailwindcss"),
  val warmup: List<String> = listOf("src/main.tsx", "src/App.tsx", "src/bonds/*.ts"),
  val installedMoleculePackages: List<String> = emptyList(),
  val declaredLocalePackages: List<String> = emptyList(),
  val declaredOptimizeIncludes: List<String> = emptyList(),
  val extraPrecacheGlobs: List<String> = emptyList(),
  val runtimeCaching: List<VitePwaRuntimeCachingRule> = emptyList(),
  val maxPrecacheFileSizeBytes: Int = DEFAULT_MAX_PRECACHE_BYTES,
  val svelteKit: Boolean = false,
  val manualChunks: Map<String, List<String>> = emptyMap(),
  val env: ViteConfigEnv = ViteConfigEnv(),
)

/** Resolved Vite dev or preview server configuration. */
data class ViteServerConfig(
  val port: Int,
  val host: String,
  val allowedHosts: List<String>?,
  val allowAllHosts: Boolean,
  val headers: Map<String, String>,
  val fsStrict: Boolean,
  val watchUsePolling: Boolean,
  val watchIntervalMs: Int?,
  val watchBinaryIntervalMs: Int?,
  val proxy: Map<String, ViteProxyRule>,
  val open: Boolean = false,
  val warmupClientFiles: List<String> = emptyList(),
)

/** Resolved Vite build configuration. */
data class ViteBuildConfig(
  val outDir: String = "dist",
  val sourcemap: Boolean = true,
  val strictExecutionOrder: Boolean = true,
  val manualChunks: Map<String, List<String>> = emptyMap(),
)

/** Full resolved Molecule Vite configuration (`@molecule/app-vite-config-default`). */
data class ResolvedViteConfig(
  val branding: ViteConfigBranding,
  val plugins: List<String>,
  val cacheDir: String?,
  val dedupe: List<String>,
  val optimizeDepsExclude: List<String>,
  val optimizeDepsInclude: List<String>,
  val server: ViteServerConfig,
  val preview: ViteServerConfig,
  val build: ViteBuildConfig,
  val pwaManifest: PwaManifest,
  val extraPrecacheGlobs: List<String>,
  val runtimeCaching: List<VitePwaRuntimeCachingRule>,
  val maxPrecacheFileSizeBytes: Int,
  val navigateFallbackDenylist: List<String>,
  val envPrefix: String = "VITE_",
  val testExclude: List<String> = listOf("**/node_modules/**", "**/.git/**", "**/dist/**", "**/e2e/**"),
  val testEnvironment: String = "node",
)

private val LOCAL_API_TARGET_REGEX =
  Regex("""^https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:/|$)""", RegexOption.IGNORE_CASE)

/** Builds the React + Tailwind default Molecule Vite configuration (`createDefaultViteConfig`). */
fun createDefaultViteConfig(
  branding: ViteConfigBranding,
  options: ViteConfigOptions = ViteConfigOptions(),
): ResolvedViteConfig =
  createFrameworkViteConfig(
    branding = branding,
    options = options.copy(frameworkPlugins = listOf("react", "tailwindcss")),
  )

/** Builds a framework-agnostic Molecule Vite configuration (`createFrameworkViteConfig`). */
fun createFrameworkViteConfig(
  branding: ViteConfigBranding,
  options: ViteConfigOptions,
): ResolvedViteConfig {
  val env = options.env
  val inSandbox = env.inMoleculeSandbox || env.viteHost != null
  val watchPolling =
    when (env.viteWatchPolling) {
      null -> inSandbox
      else -> env.viteWatchPolling != "0" && !env.viteWatchPolling.equals("false", ignoreCase = true)
    }

  val extraHosts =
    env.viteAllowedHosts
      .orEmpty()
      .split(',')
      .map { it.trim() }
      .filter { it.isNotEmpty() }
  val allowAllHosts = inSandbox || "*" in extraHosts
  val allowedHosts = if (allowAllHosts) null else listOf("localhost", ".localhost") + extraHosts
  val serverHost = env.viteHost ?: if (inSandbox) "0.0.0.0" else "localhost"

  val apiTarget =
    env.viteApiUrl?.removeSuffix("/api")
      ?: "http://localhost:${env.apiPort}"
  val isLocalTarget = LOCAL_API_TARGET_REGEX.containsMatchIn(apiTarget)
  val apiProxy =
    linkedMapOf(
      "/api" to ViteProxyRule(target = apiTarget, changeOrigin = !isLocalTarget),
      "/health" to ViteProxyRule(target = apiTarget, changeOrigin = !isLocalTarget),
      "/socket.io" to ViteProxyRule(target = apiTarget, changeOrigin = true, ws = true),
    )
  val isolationHeaders = mapOf("Origin-Agent-Cluster" to "?1")

  val isLocalePkg: (String) -> Boolean = { it.startsWith("@molecule/app-locales-") }
  val dedupe = (FRAMEWORK_RUNTIME_PACKAGES + options.installedMoleculePackages).distinct()
  val optimizeExclude = options.installedMoleculePackages.filterNot(isLocalePkg).distinct()
  val optimizeInclude = (options.declaredLocalePackages + options.declaredOptimizeIncludes).distinct()

  val plugins =
    buildList {
      add("molecule:class-map-candidates")
      addAll(options.frameworkPlugins)
      add("vite-plugin-pwa")
      add("molecule:pwa-registration")
      add("molecule:precache-page-load")
      add("molecule:push-sw")
      add("molecule-release-notes")
      add("molecule:root-relative-assets")
      add("molecule-dist-without-sourcemap")
      if (options.svelteKit) add("molecule:sveltekit-static-site")
    }

  val manifest =
    PwaManifest(
      name = branding.appName,
      shortName = branding.appName,
      description = branding.appDescription,
      themeColor = branding.brandColor,
      backgroundColor = "#ffffff",
      display = "standalone",
      startUrl = "/",
      icons = defaultPwaIcons(),
    )

  val devServer =
    ViteServerConfig(
      port = env.vitePort,
      host = serverHost,
      allowedHosts = allowedHosts,
      allowAllHosts = allowAllHosts,
      headers = isolationHeaders,
      fsStrict = !inSandbox,
      watchUsePolling = watchPolling,
      watchIntervalMs = if (watchPolling) 500 else null,
      watchBinaryIntervalMs = if (watchPolling) 1000 else null,
      proxy = apiProxy,
      open = env.viteOpen && env.browserEnv != "none",
      warmupClientFiles = options.warmup,
    )

  val previewServer =
    ViteServerConfig(
      port = env.vitePreviewPort,
      host = serverHost,
      allowedHosts = allowedHosts,
      allowAllHosts = allowAllHosts,
      headers = isolationHeaders,
      fsStrict = !inSandbox,
      watchUsePolling = false,
      watchIntervalMs = null,
      watchBinaryIntervalMs = null,
      proxy = apiProxy,
      open = false,
      warmupClientFiles = emptyList(),
    )

  return ResolvedViteConfig(
    branding = branding,
    plugins = plugins,
    cacheDir = env.viteCacheDir,
    dedupe = dedupe,
    optimizeDepsExclude = optimizeExclude,
    optimizeDepsInclude = optimizeInclude,
    server = devServer,
    preview = previewServer,
    build = ViteBuildConfig(manualChunks = options.manualChunks),
    pwaManifest = manifest,
    extraPrecacheGlobs = options.extraPrecacheGlobs.distinct(),
    runtimeCaching = options.runtimeCaching,
    maxPrecacheFileSizeBytes = options.maxPrecacheFileSizeBytes,
    navigateFallbackDenylist = listOf("""^/(?:api|health|socket\.io)(?:/|\?|$)"""),
  )
}

/** Serializes a [ResolvedViteConfig] into a portable JSON snapshot. */
fun serializeViteConfigToJson(config: ResolvedViteConfig): String {
  fun serializeServer(server: ViteServerConfig): JsonObject =
    buildJsonObject {
      put("port", server.port)
      put("host", server.host)
      if (server.allowAllHosts) {
        put("allowedHosts", true)
      } else {
        put(
          "allowedHosts",
          buildJsonArray {
            server.allowedHosts.orEmpty().forEach { add(JsonPrimitive(it)) }
          },
        )
      }
      put(
        "headers",
        buildJsonObject {
          server.headers.forEach { (k, v) -> put(k, v) }
        },
      )
      put("fsStrict", server.fsStrict)
      put("watchUsePolling", server.watchUsePolling)
      put(
        "proxy",
        buildJsonObject {
          server.proxy.forEach { (route, rule) ->
            put(
              route,
              buildJsonObject {
                put("target", rule.target)
                put("changeOrigin", rule.changeOrigin)
                if (rule.ws) put("ws", true)
              },
            )
          }
        },
      )
    }

  val root =
    buildJsonObject {
      put(
        "plugins",
        buildJsonArray {
          config.plugins.forEach { add(JsonPrimitive(it)) }
        },
      )
      config.cacheDir?.let { put("cacheDir", it) }
      put(
        "resolve",
        buildJsonObject {
          put(
            "dedupe",
            buildJsonArray {
              config.dedupe.forEach { add(JsonPrimitive(it)) }
            },
          )
        },
      )
      put(
        "optimizeDeps",
        buildJsonObject {
          put(
            "exclude",
            buildJsonArray {
              config.optimizeDepsExclude.forEach { add(JsonPrimitive(it)) }
            },
          )
          put(
            "include",
            buildJsonArray {
              config.optimizeDepsInclude.forEach { add(JsonPrimitive(it)) }
            },
          )
        },
      )
      put("server", serializeServer(config.server))
      put("preview", serializeServer(config.preview))
      put(
        "build",
        buildJsonObject {
          put("outDir", config.build.outDir)
          put("sourcemap", config.build.sourcemap)
          put("strictExecutionOrder", config.build.strictExecutionOrder)
          if (config.build.manualChunks.isNotEmpty()) {
            put(
              "manualChunks",
              buildJsonObject {
                config.build.manualChunks.forEach { (chunk, deps) ->
                  put(
                    chunk,
                    buildJsonArray {
                      deps.forEach { add(JsonPrimitive(it)) }
                    },
                  )
                }
              },
            )
          }
        },
      )
      put("envPrefix", config.envPrefix)
      put("maxPrecacheFileSizeBytes", config.maxPrecacheFileSizeBytes)
    }
  return root.toString()
}

private fun escapeRegexLiteral(input: String): String =
  buildString(input.length) {
    for (ch in input) {
      if (ch in ".*+?^\$()|[]{}\\") append('\\')
      append(ch)
    }
  }

/** Compiles a relative-path glob pattern (`*`, `**`, `?`, `{a,b}`) into an anchored [Regex]. */
fun globToRegExp(glob: String): Regex {
  val normalized = glob.trimStart('/')
  val pattern = StringBuilder("^")
  var i = 0
  while (i < normalized.length) {
    val ch = normalized[i]
    when {
      ch == '*' -> {
        if (i + 1 < normalized.length && normalized[i + 1] == '*') {
          if (i + 2 < normalized.length && normalized[i + 2] == '/') {
            pattern.append("(?:.*/)?")
            i += 3
          } else {
            pattern.append(".*")
            i += 2
          }
        } else {
          pattern.append("[^/]*")
          i++
        }
      }
      ch == '?' -> {
        pattern.append("[^/]")
        i++
      }
      ch == '{' -> {
        val close = normalized.indexOf('}', i + 1)
        if (close > i) {
          val alts =
            normalized
              .substring(i + 1, close)
              .split(',')
              .map { alt -> escapeRegexLiteral(alt) }
          pattern.append("(?:").append(alts.joinToString("|")).append(")")
          i = close + 1
        } else {
          pattern.append("\\{")
          i++
        }
      }
      else -> {
        pattern.append(escapeRegexLiteral(ch.toString()))
        i++
      }
    }
  }
  pattern.append('$')
  return Regex(pattern.toString())
}

private val JS_SCRIPT_EXT_REGEX = Regex("""\.[cm]?js$""")
private val SOURCE_MAP_COMMENT_REGEX = Regex("""^//# sourceMappingURL=.*$""", RegexOption.MULTILINE)

/** True when [filePath] is a Molecule package's own JS script under `node_modules/@molecule/`. */
fun isMoleculePackageScript(filePath: String): Boolean {
  if (!JS_SCRIPT_EXT_REGEX.containsMatchIn(filePath)) return false
  val normalized = filePath.replace('\\', '/')
  val at = normalized.lastIndexOf("/node_modules/")
  return at >= 0 && normalized.startsWith("@molecule/", at + "/node_modules/".length)
}

/** Strips trailing `//# sourceMappingURL=` comments from a compiled JS module. */
fun stripSourceMappingUrl(code: String): String = code.replace(SOURCE_MAP_COMMENT_REGEX, "")

/** Sanitizes a push notification click target href to a safe relative `/...` path or `http(s)://` URL. */
fun sanitizePushNotificationHref(raw: String?): String {
  if (raw == null) return "/"
  val trimmed = raw.trim()
  if (trimmed.isEmpty()) return "/"
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\")) {
    return trimmed
  }
  if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
    return trimmed
  }
  return "/"
}

/** Normalized web-push payload consumed by `push-sw.js`. */
data class NormalizedPushSwPayload(
  val title: String,
  val body: String? = null,
  val href: String = "/",
  val suppressWhenFocused: Boolean = false,
)

/** Normalizes both flat `{ title, body, href }` and `{ title, options: { body, data } }` push payloads. */
fun normalizePushSwPayload(rawJsonOrText: String): NormalizedPushSwPayload? {
  val trimmed = rawJsonOrText.trim()
  if (trimmed.isEmpty()) return null
  val obj =
    try {
      Json.parseToJsonElement(trimmed).jsonObject
    } catch (_: Exception) {
      return NormalizedPushSwPayload(title = trimmed)
    }
  val title = obj["title"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
  val optionsObj = obj["options"] as? JsonObject
  val body = optionsObj?.get("body")?.jsonPrimitive?.contentOrNull ?: obj["body"]?.jsonPrimitive?.contentOrNull
  val dataObj = optionsObj?.get("data") as? JsonObject
  val rawHref = dataObj?.get("href")?.jsonPrimitive?.contentOrNull ?: obj["href"]?.jsonPrimitive?.contentOrNull
  val suppress =
    obj["suppressWhenFocused"]?.jsonPrimitive?.booleanOrNull == true ||
      dataObj?.get("suppressWhenFocused")?.jsonPrimitive?.booleanOrNull == true
  return NormalizedPushSwPayload(
    title = title,
    body = body,
    href = sanitizePushNotificationHref(rawHref),
    suppressWhenFocused = suppress,
  )
}
