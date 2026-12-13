package dev.molecule

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** Post-processes a space-separated class string (e.g. Tailwind conflict merging). */
typealias ClassMerger = (String) -> String

/** Document root abstraction whose class list can reflect the active colour mode. */
interface StyleModeRoot {
  fun toggleClass(
    token: String,
    force: Boolean? = null,
  )

  fun hasClass(token: String): Boolean
}

/** Mutable in-memory [StyleModeRoot] suitable for tests and non-DOM targets. */
class MutableStyleModeRoot(
  initialClasses: Set<String> = emptySet(),
) : StyleModeRoot {
  private val classes = LinkedHashSet(initialClasses)

  override fun toggleClass(
    token: String,
    force: Boolean?,
  ) {
    when (force) {
      true -> classes.add(token)
      false -> classes.remove(token)
      null -> if (!classes.add(token)) classes.remove(token)
    }
  }

  override fun hasClass(token: String): Boolean = token in classes

  fun allClasses(): Set<String> = classes.toSet()
}

/** Callback invoked by [applyStyleMode] to reflect colour mode onto a [StyleModeRoot]. */
typealias ModeMarker = (StyleModeRoot, String) -> Unit

/** Styling provider contract (`@molecule/app-styling`). */
interface StylingProvider {
  val name: String

  fun mergeClasses(className: String): String

  fun applyMode(
    root: StyleModeRoot,
    mode: String,
  )

  fun prefix(
    prefix: String,
    vararg classes: String,
  ): String
}

/** Registry bond key for `@molecule/app-styling`. */
val stylingKey = Key<StylingProvider>("styling")

private var activeClassMerger: ClassMerger? = null
private var activeModeMarker: ModeMarker? = null

/** Registers or clears the active class-name merger used by [cn]. */
fun setClassMerger(merger: ClassMerger?) {
  activeClassMerger = merger
}

/** Returns the currently registered class-name merger, or `null` if none is set. */
fun getClassMerger(): ClassMerger? = activeClassMerger

/** Registers or clears the colour-mode marker used by [applyStyleMode]. */
fun setModeMarker(marker: ModeMarker?) {
  activeModeMarker = marker
}

/** Applies colour mode (`"light"`, `"dark"`) to [root] via the registered [ModeMarker]. */
fun applyStyleMode(
  root: StyleModeRoot,
  mode: String,
) {
  activeModeMarker?.invoke(root, mode)
}

private fun appendClassValue(
  value: Any?,
  out: MutableList<String>,
) {
  when (value) {
    null, false -> Unit
    true -> Unit
    is String -> if (value.isNotBlank()) out.add(value.trim())
    is Number -> out.add(value.toString())
    is Iterable<*> -> value.forEach { appendClassValue(it, out) }
    is Array<*> -> value.forEach { appendClassValue(it, out) }
    is Map<*, *> -> {
      for ((k, v) in value) {
        val enabled =
          when (v) {
            is Boolean -> v
            is Number -> v.toDouble() != 0.0
            is String -> v.isNotEmpty()
            null -> false
            else -> true
          }
        if (enabled && k != null) {
          val keyStr = k.toString().trim()
          if (keyStr.isNotEmpty()) out.add(keyStr)
        }
      }
    }
    else -> Unit
  }
}

/** Concatenates truthy class values without conflict merging (strings, numbers, maps, iterables, arrays). */
fun cx(vararg classes: Any?): String {
  val parts = mutableListOf<String>()
  for (item in classes) {
    appendClassValue(item, parts)
  }
  return parts.joinToString(" ").trim()
}

/**
 * Merges class names, filtering falsy values and applying [merger] (or the active global
 * [ClassMerger] registered via [setClassMerger]).
 */
fun cn(
  vararg classes: Any?,
  merger: ClassMerger? = null,
): String {
  val joined = cx(*classes)
  if (joined.isEmpty()) return ""
  val effectiveMerger = merger ?: activeClassMerger
  return effectiveMerger?.invoke(joined) ?: joined
}

/** Compound variant rule matching multiple variant keys to emit [className]. */
data class CvaCompoundVariant(
  val conditions: Map<String, String>,
  val className: String,
)

/** Configuration for a CVA variant builder (`@molecule/app-styling`). */
data class CvaConfig(
  val variants: Map<String, Map<String, String>> = emptyMap(),
  val defaultVariants: Map<String, String> = emptyMap(),
  val compoundVariants: List<CvaCompoundVariant> = emptyList(),
)

/** Class Variance Authority (CVA) variant resolver (`@molecule/app-styling`). */
class CvaVariantBuilder(
  val base: String,
  val config: CvaConfig = CvaConfig(),
  val merger: ClassMerger? = null,
) {
  operator fun invoke(
    props: Map<String, String>? = null,
    extraClass: String? = null,
  ): String {
    val tokens = mutableListOf<Any?>()
    if (base.isNotBlank()) tokens.add(base)

    for ((variantKey, options) in config.variants) {
      val selected = props?.get(variantKey) ?: config.defaultVariants[variantKey]
      if (selected != null) {
        val variantClass = options[selected]
        if (!variantClass.isNullOrBlank()) tokens.add(variantClass)
      }
    }

    if (props != null && config.compoundVariants.isNotEmpty()) {
      for (compound in config.compoundVariants) {
        val matches =
          compound.conditions.all { (key, expected) ->
            val actual = props[key] ?: config.defaultVariants[key]
            actual == expected
          }
        if (matches && compound.className.isNotBlank()) {
          tokens.add(compound.className)
        }
      }
    }

    if (!extraClass.isNullOrBlank()) {
      tokens.add(extraClass)
    }

    return cn(*tokens.toTypedArray(), merger = merger)
  }
}

/** Creates a CVA variant builder with [base], [config], and optional [merger]. */
fun cva(
  base: String,
  config: CvaConfig = CvaConfig(),
  merger: ClassMerger? = null,
): CvaVariantBuilder = CvaVariantBuilder(base = base, config = config, merger = merger)

private val CAMEL_TO_KEBAB_REGEX = Regex("""([a-z0-9])([A-Z])""")

/** Converts a camelCase identifier into kebab-case (e.g. `borderRadius` -> `border-radius`). */
fun camelToKebab(str: String): String = CAMEL_TO_KEBAB_REGEX.replace(str) { "${it.groupValues[1]}-${it.groupValues[2]}" }.lowercase()

/** Converts a Molecule theme [JsonObject] into CSS custom properties (`--color-*`, `--spacing-*`, etc.). */
fun themeToCssVariables(theme: JsonObject): Map<String, String> {
  val vars = linkedMapOf<String, String>()
  theme["colors"]?.jsonObject?.forEach { (k, v) ->
    v.jsonPrimitive.contentOrNull?.let { vars["--color-${camelToKebab(k)}"] = it }
  }
  theme["spacing"]?.jsonObject?.forEach { (k, v) ->
    v.jsonPrimitive.contentOrNull?.let { vars["--spacing-$k"] = it }
  }
  theme["typography"]?.jsonObject?.get("fontSize")?.jsonObject?.forEach { (k, v) ->
    v.jsonPrimitive.contentOrNull?.let { vars["--font-size-$k"] = it }
  }
  theme["borderRadius"]?.jsonObject?.forEach { (k, v) ->
    v.jsonPrimitive.contentOrNull?.let { vars["--radius-$k"] = it }
  }
  theme["shadows"]?.jsonObject?.forEach { (k, v) ->
    v.jsonPrimitive.contentOrNull?.let { vars["--shadow-$k"] = it }
  }
  return vars
}

/** Formats a map of CSS custom properties into a CSS rule block (e.g. `:root { ... }`). */
fun formatCssVariablesBlock(
  variables: Map<String, String>,
  selector: String = ":root",
): String {
  if (variables.isEmpty()) return "$selector {}"
  val body = variables.entries.joinToString("\n") { (k, v) -> "  $k: $v;" }
  return "$selector {\n$body\n}"
}

// ============================================================================
// @molecule/app-styling-tailwind — Conflict Resolution, Theme Mapping, Presets
// ============================================================================

private val DISPLAY_UTILITIES =
  setOf(
    "block",
    "inline-block",
    "inline",
    "flex",
    "inline-flex",
    "grid",
    "inline-grid",
    "table",
    "inline-table",
    "table-caption",
    "table-cell",
    "table-column",
    "table-column-group",
    "table-footer-group",
    "table-header-group",
    "table-row-group",
    "table-row",
    "flow-root",
    "contents",
    "list-item",
    "hidden",
  )

private val POSITION_UTILITIES = setOf("static", "fixed", "absolute", "relative", "sticky")
private val VISIBILITY_UTILITIES = setOf("visible", "invisible", "collapse")
private val FLEX_DIR_UTILITIES = setOf("flex-row", "flex-row-reverse", "flex-col", "flex-col-reverse")
private val FLEX_WRAP_UTILITIES = setOf("flex-wrap", "flex-wrap-reverse", "flex-nowrap")
private val FLEX_SHORTHAND_UTILITIES = setOf("flex-1", "flex-auto", "flex-initial", "flex-none")
private val FONT_SIZE_UTILITIES =
  setOf(
    "text-xs",
    "text-sm",
    "text-base",
    "text-lg",
    "text-xl",
    "text-2xl",
    "text-3xl",
    "text-4xl",
    "text-5xl",
    "text-6xl",
    "text-7xl",
    "text-8xl",
    "text-9xl",
  )
private val TEXT_ALIGN_UTILITIES = setOf("text-left", "text-center", "text-right", "text-justify", "text-start", "text-end")
private val TEXT_WRAP_UTILITIES = setOf("text-wrap", "text-nowrap", "text-balance", "text-pretty")
private val TEXT_OVERFLOW_UTILITIES = setOf("text-ellipsis", "text-clip")
private val FONT_WEIGHT_UTILITIES =
  setOf(
    "font-thin",
    "font-extralight",
    "font-light",
    "font-normal",
    "font-medium",
    "font-semibold",
    "font-bold",
    "font-extrabold",
    "font-black",
  )
private val FONT_FAMILY_UTILITIES = setOf("font-sans", "font-serif", "font-mono")
private val TEXT_DECORATION_UTILITIES = setOf("underline", "overline", "line-through", "no-underline")
private val TEXT_TRANSFORM_UTILITIES = setOf("uppercase", "lowercase", "capitalize", "normal-case")
private val BORDER_STYLE_UTILITIES =
  setOf("border-solid", "border-dashed", "border-dotted", "border-double", "border-hidden", "border-none")
private val BORDER_WIDTH_VALUES = setOf("0", "2", "4", "8")
private val RING_WIDTH_VALUES = setOf("0", "1", "2", "4", "8")
private val SHADOW_SIZE_UTILITIES =
  setOf(
    "shadow",
    "shadow-none",
    "shadow-2xs",
    "shadow-xs",
    "shadow-sm",
    "shadow-md",
    "shadow-lg",
    "shadow-xl",
    "shadow-2xl",
    "shadow-inner",
  )
private val BG_SIZE_UTILITIES = setOf("bg-auto", "bg-cover", "bg-contain")
private val BG_REPEAT_UTILITIES =
  setOf("bg-repeat", "bg-no-repeat", "bg-repeat-x", "bg-repeat-y", "bg-repeat-round", "bg-repeat-space")

private data class ParsedTailwindToken(
  val raw: String,
  val modifierKey: String,
  val base: String,
)

private fun splitTailwindToken(token: String): ParsedTailwindToken {
  val modifiers = mutableListOf<String>()
  var bracketDepth = 0
  var start = 0
  for (i in token.indices) {
    when (token[i]) {
      '[' -> bracketDepth++
      ']' -> if (bracketDepth > 0) bracketDepth--
      ':' -> {
        if (bracketDepth == 0) {
          modifiers.add(token.substring(start, i))
          start = i + 1
        }
      }
    }
  }
  val rawBase = token.substring(start)
  val important = rawBase.startsWith("!")
  val base = if (important) rawBase.substring(1) else rawBase
  val normalizedMods =
    buildList {
      addAll(modifiers.sorted())
      if (important) add("!")
    }.joinToString(":")
  return ParsedTailwindToken(raw = token, modifierKey = normalizedMods, base = base)
}

private data class TailwindGroupMatch(
  val group: String,
  val invalidates: List<String> = emptyList(),
)

private fun isArbitraryLength(body: String): Boolean {
  if (!body.startsWith("[") || !body.endsWith("]")) return false
  val inner = body.substring(1, body.length - 1).lowercase()
  return inner.endsWith("px") || inner.endsWith("rem") || inner.endsWith("em") || inner.endsWith("%") || inner.startsWith("length:")
}

private fun classifyTailwindUtility(base: String): TailwindGroupMatch? {
  val unsigned = if (base.startsWith("-")) base.substring(1) else base
  return when {
    base in DISPLAY_UTILITIES -> TailwindGroupMatch("display")
    base in POSITION_UTILITIES -> TailwindGroupMatch("position")
    base in VISIBILITY_UTILITIES -> TailwindGroupMatch("visibility")
    base in FLEX_DIR_UTILITIES -> TailwindGroupMatch("flex-direction")
    base in FLEX_WRAP_UTILITIES -> TailwindGroupMatch("flex-wrap")
    base in FLEX_SHORTHAND_UTILITIES || base.startsWith("flex-[") -> TailwindGroupMatch("flex")
    base == "grow" || base.startsWith("grow-") -> TailwindGroupMatch("grow")
    base == "shrink" || base.startsWith("shrink-") -> TailwindGroupMatch("shrink")
    base.startsWith("justify-items-") -> TailwindGroupMatch("justify-items")
    base.startsWith("justify-self-") -> TailwindGroupMatch("justify-self")
    base.startsWith("justify-") -> TailwindGroupMatch("justify-content")
    base.startsWith("items-") -> TailwindGroupMatch("align-items")
    base.startsWith("self-") -> TailwindGroupMatch("align-self")
    base.startsWith("content-") -> TailwindGroupMatch("align-content")
    base.startsWith("grid-cols-") -> TailwindGroupMatch("grid-cols")
    base.startsWith("grid-rows-") -> TailwindGroupMatch("grid-rows")
    base.startsWith("gap-x-") -> TailwindGroupMatch("gap-x")
    base.startsWith("gap-y-") -> TailwindGroupMatch("gap-y")
    base.startsWith("gap-") -> TailwindGroupMatch("gap", listOf("gap-x", "gap-y"))
    base.startsWith("p-") -> TailwindGroupMatch("p", listOf("px", "py", "pt", "pr", "pb", "pl", "ps", "pe"))
    base.startsWith("px-") -> TailwindGroupMatch("px", listOf("pl", "pr"))
    base.startsWith("py-") -> TailwindGroupMatch("py", listOf("pt", "pb"))
    base.startsWith("pt-") -> TailwindGroupMatch("pt")
    base.startsWith("pr-") -> TailwindGroupMatch("pr")
    base.startsWith("pb-") -> TailwindGroupMatch("pb")
    base.startsWith("pl-") -> TailwindGroupMatch("pl")
    base.startsWith("ps-") -> TailwindGroupMatch("ps")
    base.startsWith("pe-") -> TailwindGroupMatch("pe")
    unsigned.startsWith("m-") -> TailwindGroupMatch("m", listOf("mx", "my", "mt", "mr", "mb", "ml", "ms", "me"))
    unsigned.startsWith("mx-") -> TailwindGroupMatch("mx", listOf("ml", "mr"))
    unsigned.startsWith("my-") -> TailwindGroupMatch("my", listOf("mt", "mb"))
    unsigned.startsWith("mt-") -> TailwindGroupMatch("mt")
    unsigned.startsWith("mr-") -> TailwindGroupMatch("mr")
    unsigned.startsWith("mb-") -> TailwindGroupMatch("mb")
    unsigned.startsWith("ml-") -> TailwindGroupMatch("ml")
    unsigned.startsWith("ms-") -> TailwindGroupMatch("ms")
    unsigned.startsWith("me-") -> TailwindGroupMatch("me")
    unsigned.startsWith("inset-x-") -> TailwindGroupMatch("inset-x", listOf("left", "right"))
    unsigned.startsWith("inset-y-") -> TailwindGroupMatch("inset-y", listOf("top", "bottom"))
    unsigned.startsWith("inset-") -> TailwindGroupMatch("inset", listOf("inset-x", "inset-y", "top", "right", "bottom", "left"))
    unsigned.startsWith("top-") -> TailwindGroupMatch("top")
    unsigned.startsWith("right-") -> TailwindGroupMatch("right")
    unsigned.startsWith("bottom-") -> TailwindGroupMatch("bottom")
    unsigned.startsWith("left-") -> TailwindGroupMatch("left")
    base.startsWith("size-") -> TailwindGroupMatch("size", listOf("w", "h"))
    base.startsWith("w-") -> TailwindGroupMatch("w")
    base.startsWith("h-") -> TailwindGroupMatch("h")
    base.startsWith("min-w-") -> TailwindGroupMatch("min-w")
    base.startsWith("max-w-") -> TailwindGroupMatch("max-w")
    base.startsWith("min-h-") -> TailwindGroupMatch("min-h")
    base.startsWith("max-h-") -> TailwindGroupMatch("max-h")
    base.startsWith("overflow-x-") -> TailwindGroupMatch("overflow-x")
    base.startsWith("overflow-y-") -> TailwindGroupMatch("overflow-y")
    base.startsWith("overflow-") -> TailwindGroupMatch("overflow", listOf("overflow-x", "overflow-y"))
    base in FONT_SIZE_UTILITIES || (base.startsWith("text-") && isArbitraryLength(base.removePrefix("text-"))) ->
      TailwindGroupMatch("font-size")
    base in TEXT_ALIGN_UTILITIES -> TailwindGroupMatch("text-align")
    base in TEXT_WRAP_UTILITIES -> TailwindGroupMatch("text-wrap")
    base in TEXT_OVERFLOW_UTILITIES -> TailwindGroupMatch("text-overflow")
    base.startsWith("text-") -> TailwindGroupMatch("text-color")
    base in FONT_WEIGHT_UTILITIES -> TailwindGroupMatch("font-weight")
    base in FONT_FAMILY_UTILITIES -> TailwindGroupMatch("font-family")
    base.startsWith("leading-") -> TailwindGroupMatch("leading")
    base.startsWith("tracking-") -> TailwindGroupMatch("tracking")
    base in TEXT_DECORATION_UTILITIES -> TailwindGroupMatch("text-decoration")
    base in TEXT_TRANSFORM_UTILITIES -> TailwindGroupMatch("text-transform")
    base.startsWith("bg-clip-") -> TailwindGroupMatch("bg-clip")
    base.startsWith("bg-origin-") -> TailwindGroupMatch("bg-origin")
    base in BG_REPEAT_UTILITIES -> TailwindGroupMatch("bg-repeat")
    base in BG_SIZE_UTILITIES -> TailwindGroupMatch("bg-size")
    base.startsWith("bg-gradient-") -> TailwindGroupMatch("bg-image")
    base.startsWith("bg-") -> TailwindGroupMatch("bg-color")
    base == "rounded" ||
      (
        base.startsWith("rounded-") &&
          !base.startsWith("rounded-t-") &&
          !base.startsWith("rounded-r-") &&
          !base.startsWith("rounded-b-") &&
          !base.startsWith("rounded-l-") &&
          !base.startsWith("rounded-tl-") &&
          !base.startsWith("rounded-tr-") &&
          !base.startsWith("rounded-br-") &&
          !base.startsWith("rounded-bl-") &&
          base !in setOf("rounded-t", "rounded-r", "rounded-b", "rounded-l", "rounded-tl", "rounded-tr", "rounded-br", "rounded-bl")
      ) ->
      TailwindGroupMatch(
        "rounded",
        listOf("rounded-t", "rounded-r", "rounded-b", "rounded-l", "rounded-tl", "rounded-tr", "rounded-br", "rounded-bl"),
      )
    base == "rounded-tl" || base.startsWith("rounded-tl-") -> TailwindGroupMatch("rounded-tl")
    base == "rounded-tr" || base.startsWith("rounded-tr-") -> TailwindGroupMatch("rounded-tr")
    base == "rounded-br" || base.startsWith("rounded-br-") -> TailwindGroupMatch("rounded-br")
    base == "rounded-bl" || base.startsWith("rounded-bl-") -> TailwindGroupMatch("rounded-bl")
    base == "rounded-t" || base.startsWith("rounded-t-") -> TailwindGroupMatch("rounded-t", listOf("rounded-tl", "rounded-tr"))
    base == "rounded-r" || base.startsWith("rounded-r-") -> TailwindGroupMatch("rounded-r", listOf("rounded-tr", "rounded-br"))
    base == "rounded-b" || base.startsWith("rounded-b-") -> TailwindGroupMatch("rounded-b", listOf("rounded-bl", "rounded-br"))
    base == "rounded-l" || base.startsWith("rounded-l-") -> TailwindGroupMatch("rounded-l", listOf("rounded-tl", "rounded-bl"))
    base == "border" || (base.startsWith("border-") && base.removePrefix("border-") in BORDER_WIDTH_VALUES) ->
      TailwindGroupMatch("border-w", listOf("border-x-w", "border-y-w", "border-t-w", "border-r-w", "border-b-w", "border-l-w"))
    base == "border-x" || (base.startsWith("border-x-") && base.removePrefix("border-x-") in BORDER_WIDTH_VALUES) ->
      TailwindGroupMatch("border-x-w", listOf("border-l-w", "border-r-w"))
    base == "border-y" || (base.startsWith("border-y-") && base.removePrefix("border-y-") in BORDER_WIDTH_VALUES) ->
      TailwindGroupMatch("border-y-w", listOf("border-t-w", "border-b-w"))
    base == "border-t" || (base.startsWith("border-t-") && base.removePrefix("border-t-") in BORDER_WIDTH_VALUES) ->
      TailwindGroupMatch("border-t-w")
    base == "border-r" || (base.startsWith("border-r-") && base.removePrefix("border-r-") in BORDER_WIDTH_VALUES) ->
      TailwindGroupMatch("border-r-w")
    base == "border-b" || (base.startsWith("border-b-") && base.removePrefix("border-b-") in BORDER_WIDTH_VALUES) ->
      TailwindGroupMatch("border-b-w")
    base == "border-l" || (base.startsWith("border-l-") && base.removePrefix("border-l-") in BORDER_WIDTH_VALUES) ->
      TailwindGroupMatch("border-l-w")
    base in BORDER_STYLE_UTILITIES -> TailwindGroupMatch("border-style")
    base.startsWith("border-") -> TailwindGroupMatch("border-color")
    base == "ring" || (base.startsWith("ring-") && base.removePrefix("ring-") in RING_WIDTH_VALUES) ->
      TailwindGroupMatch("ring-w")
    base.startsWith("ring-offset-") && base.removePrefix("ring-offset-") in RING_WIDTH_VALUES ->
      TailwindGroupMatch("ring-offset-w")
    base.startsWith("ring-offset-") -> TailwindGroupMatch("ring-offset-color")
    base.startsWith("ring-") -> TailwindGroupMatch("ring-color")
    base in SHADOW_SIZE_UTILITIES -> TailwindGroupMatch("shadow")
    base.startsWith("shadow-") -> TailwindGroupMatch("shadow-color")
    base.startsWith("opacity-") -> TailwindGroupMatch("opacity")
    unsigned.startsWith("z-") -> TailwindGroupMatch("z")
    base.startsWith("cursor-") -> TailwindGroupMatch("cursor")
    base.startsWith("pointer-events-") -> TailwindGroupMatch("pointer-events")
    base == "transition" || base.startsWith("transition-") -> TailwindGroupMatch("transition")
    base.startsWith("duration-") -> TailwindGroupMatch("duration")
    base.startsWith("outline-") && base != "outline-none" && base.removePrefix("outline-") in BORDER_WIDTH_VALUES ->
      TailwindGroupMatch("outline-w")
    base == "outline-none" || base == "outline" -> TailwindGroupMatch("outline-style")
    else -> null
  }
}

/**
 * Resolves conflicting Tailwind CSS utility classes, keeping the last winning utility per
 * modifier-scoped conflict group while preserving relative ordering.
 */
fun tailwindMerge(className: String): String {
  val rawTokens = className.trim().split(Regex("""\s+""")).filter { it.isNotEmpty() }
  if (rawTokens.size <= 1) return rawTokens.firstOrNull().orEmpty()

  val blocked = hashSetOf<String>()
  val seenExact = hashSetOf<String>()
  val keptReversed = mutableListOf<String>()

  for (i in rawTokens.lastIndex downTo 0) {
    val parsed = splitTailwindToken(rawTokens[i])
    val match = classifyTailwindUtility(parsed.base)
    if (match == null) {
      if (seenExact.add(parsed.raw)) {
        keptReversed.add(parsed.raw)
      }
      continue
    }
    val key = "${parsed.modifierKey}|${match.group}"
    if (key in blocked) continue
    keptReversed.add(parsed.raw)
    blocked.add(key)
    for (invalidated in match.invalidates) {
      blocked.add("${parsed.modifierKey}|$invalidated")
    }
  }
  return keptReversed.asReversed().joinToString(" ")
}

/** Tailwind CSS styling provider (`@molecule/app-styling-tailwind`). */
class TailwindStylingProvider : StylingProvider {
  override val name: String = "tailwind"

  override fun mergeClasses(className: String): String = tailwindMerge(className)

  override fun applyMode(
    root: StyleModeRoot,
    mode: String,
  ) {
    root.toggleClass("dark", mode == "dark")
    root.toggleClass("light", mode == "light")
  }

  override fun prefix(
    prefix: String,
    vararg classes: String,
  ): String = classes.filter { it.isNotBlank() }.joinToString(" ") { "$prefix:$it" }
}

/** Activates the Tailwind class merger and dark/light mode marker globally. */
fun setupTailwindStyling(): TailwindStylingProvider {
  val provider = TailwindStylingProvider()
  setClassMerger { provider.mergeClasses(it) }
  setModeMarker { root, mode -> provider.applyMode(root, mode) }
  return provider
}

/** Responsive breakpoint keys matching `@molecule/app-styling-tailwind`. */
enum class StyleBreakpoint(
  val wire: String,
) {
  MobileS("mobileS"),
  MobileM("mobileM"),
  MobileL("mobileL"),
  Tablet("tablet"),
  Laptop("laptop"),
  LaptopL("laptopL"),
  Desktop("desktop"),
  Sm("sm"),
  Md("md"),
  Lg("lg"),
  Xl("xl"),
  TwoXl("2xl"),
}

/** Merges responsive Tailwind classes via [cn] with Tailwind conflict merging. */
fun responsiveClasses(vararg classes: String?): String = cn(*classes, merger = { tailwindMerge(it) })

/** Hides below [breakpoint] and shows as `block` at/above it (`"hidden <bp>:block"`). */
fun showAtBreakpoint(breakpoint: String): String = "hidden $breakpoint:block"

/** Overload accepting a typed [StyleBreakpoint]. */
fun showAtBreakpoint(breakpoint: StyleBreakpoint): String = showAtBreakpoint(breakpoint.wire)

/** Shows below [breakpoint] and hides at/above it (`"block <bp>:hidden"`). */
fun hideAtBreakpoint(breakpoint: String): String = "block $breakpoint:hidden"

/** Overload accepting a typed [StyleBreakpoint]. */
fun hideAtBreakpoint(breakpoint: StyleBreakpoint): String = hideAtBreakpoint(breakpoint.wire)

/** Prefixes each class with `dark:`. */
fun darkClasses(vararg classes: String): String = classes.filter { it.isNotBlank() }.joinToString(" ") { "dark:$it" }

/** Prefixes each class with `hover:`. */
fun hoverClasses(vararg classes: String): String = classes.filter { it.isNotBlank() }.joinToString(" ") { "hover:$it" }

/** Prefixes each class with `focus:`. */
fun focusClasses(vararg classes: String): String = classes.filter { it.isNotBlank() }.joinToString(" ") { "focus:$it" }

/** Prefixes each class with `active:`. */
fun activeClasses(vararg classes: String): String = classes.filter { it.isNotBlank() }.joinToString(" ") { "active:$it" }

/** Prefixes each class with `disabled:`. */
fun disabledClasses(vararg classes: String): String = classes.filter { it.isNotBlank() }.joinToString(" ") { "disabled:$it" }

/** Prefixes each class with `group-hover:`. */
fun groupHoverClasses(vararg classes: String): String = classes.filter { it.isNotBlank() }.joinToString(" ") { "group-hover:$it" }

/** Tailwind CVA preset for buttons (`@molecule/app-styling-tailwind`). */
val tailwindButtonClasses: CvaVariantBuilder =
  cva(
    base =
      "inline-flex items-center justify-center rounded-md font-medium transition-colors " +
        "focus:outline-none focus:ring-2 focus:ring-offset-2 disabled:opacity-50 disabled:pointer-events-none",
    config =
      CvaConfig(
        variants =
          mapOf(
            "variant" to
              mapOf(
                "primary" to "bg-primary text-white hover:bg-primary-dark focus:ring-primary",
                "secondary" to "bg-secondary text-white hover:bg-secondary-dark focus:ring-secondary",
                "outline" to "border border-border bg-transparent hover:bg-surface-secondary focus:ring-primary",
                "ghost" to "bg-transparent hover:bg-surface-secondary focus:ring-primary",
                "danger" to "bg-error text-white hover:bg-error/90 focus:ring-error",
              ),
            "size" to
              mapOf(
                "sm" to "h-8 px-3 text-sm",
                "md" to "h-10 px-4 text-base",
                "lg" to "h-12 px-6 text-lg",
              ),
          ),
        defaultVariants = mapOf("variant" to "primary", "size" to "md"),
      ),
    merger = { tailwindMerge(it) },
  )

/** Tailwind CVA preset for inputs (`@molecule/app-styling-tailwind`). */
val tailwindInputClasses: CvaVariantBuilder =
  cva(
    base =
      "w-full rounded-md border bg-background transition-colors focus:outline-none " +
        "focus:ring-2 focus:ring-offset-0 disabled:opacity-50 disabled:cursor-not-allowed",
    config =
      CvaConfig(
        variants =
          mapOf(
            "variant" to
              mapOf(
                "default" to "border-border focus:border-primary focus:ring-primary/20",
                "error" to "border-error focus:border-error focus:ring-error/20",
                "success" to "border-success focus:border-success focus:ring-success/20",
              ),
            "size" to
              mapOf(
                "sm" to "h-8 px-2 text-sm",
                "md" to "h-10 px-3 text-base",
                "lg" to "h-12 px-4 text-lg",
              ),
          ),
        defaultVariants = mapOf("variant" to "default", "size" to "md"),
      ),
    merger = { tailwindMerge(it) },
  )

/** Tailwind CVA preset for cards (`@molecule/app-styling-tailwind`). */
val tailwindCardClasses: CvaVariantBuilder =
  cva(
    base = "rounded-lg border bg-surface",
    config =
      CvaConfig(
        variants =
          mapOf(
            "variant" to
              mapOf(
                "default" to "border-border shadow-sm",
                "elevated" to "border-transparent shadow-lg",
                "outline" to "border-border shadow-none",
              ),
            "padding" to
              mapOf(
                "none" to "p-0",
                "sm" to "p-3",
                "md" to "p-4",
                "lg" to "p-6",
              ),
          ),
        defaultVariants = mapOf("variant" to "default", "padding" to "md"),
      ),
    merger = { tailwindMerge(it) },
  )

/** Tailwind CVA preset for badges (`@molecule/app-styling-tailwind`). */
val tailwindBadgeClasses: CvaVariantBuilder =
  cva(
    base = "inline-flex items-center rounded-full font-medium",
    config =
      CvaConfig(
        variants =
          mapOf(
            "variant" to
              mapOf(
                "default" to "bg-surface-secondary text-foreground",
                "primary" to "bg-primary/10 text-primary",
                "secondary" to "bg-secondary/10 text-secondary",
                "success" to "bg-success/10 text-success",
                "warning" to "bg-warning/10 text-warning",
                "error" to "bg-error/10 text-error",
              ),
            "size" to
              mapOf(
                "sm" to "px-2 py-0.5 text-xs",
                "md" to "px-2.5 py-0.5 text-sm",
                "lg" to "px-3 py-1 text-base",
              ),
          ),
        defaultVariants = mapOf("variant" to "default", "size" to "md"),
      ),
    merger = { tailwindMerge(it) },
  )

private fun JsonObject.str(key: String): String = this[key]?.jsonPrimitive?.contentOrNull.orEmpty()

/** Converts a Molecule theme [JsonObject] into a Tailwind `theme.extend` JSON object. */
fun themeToTailwindConfig(theme: JsonObject): JsonObject {
  val colors = theme["colors"]?.jsonObject ?: buildJsonObject {}
  val spacing = theme["spacing"]?.jsonObject ?: buildJsonObject {}
  val radius = theme["borderRadius"]?.jsonObject ?: buildJsonObject {}
  val shadows = theme["shadows"]?.jsonObject ?: buildJsonObject {}
  val transitions = theme["transitions"]?.jsonObject ?: buildJsonObject {}
  val zIndex = theme["zIndex"]?.jsonObject ?: buildJsonObject {}
  val typography = theme["typography"]?.jsonObject ?: buildJsonObject {}
  val fontFamily = typography["fontFamily"]?.jsonObject ?: buildJsonObject {}
  val fontSize = typography["fontSize"]?.jsonObject ?: buildJsonObject {}
  val fontWeight = typography["fontWeight"]?.jsonObject ?: buildJsonObject {}
  val lineHeight = typography["lineHeight"]?.jsonObject ?: buildJsonObject {}

  return buildJsonObject {
    put(
      "colors",
      buildJsonObject {
        put(
          "background",
          buildJsonObject {
            put("DEFAULT", colors.str("background"))
            put("secondary", colors.str("backgroundSecondary"))
            put("tertiary", colors.str("backgroundTertiary"))
          },
        )
        put(
          "surface",
          buildJsonObject {
            put("DEFAULT", colors.str("surface"))
            put("secondary", colors.str("surfaceSecondary"))
          },
        )
        put(
          "foreground",
          buildJsonObject {
            put("DEFAULT", colors.str("text"))
            put("secondary", colors.str("textSecondary"))
            put("tertiary", colors.str("textTertiary"))
            put("inverse", colors.str("textInverse"))
          },
        )
        put(
          "primary",
          buildJsonObject {
            put("DEFAULT", colors.str("primary"))
            put("light", colors.str("primaryLight"))
            put("dark", colors.str("primaryDark"))
          },
        )
        put(
          "secondary",
          buildJsonObject {
            put("DEFAULT", colors.str("secondary"))
            put("light", colors.str("secondaryLight"))
            put("dark", colors.str("secondaryDark"))
          },
        )
        put(
          "success",
          buildJsonObject {
            put("DEFAULT", colors.str("success"))
            put("light", colors.str("successLight"))
          },
        )
        put(
          "warning",
          buildJsonObject {
            put("DEFAULT", colors.str("warning"))
            put("light", colors.str("warningLight"))
          },
        )
        put(
          "error",
          buildJsonObject {
            put("DEFAULT", colors.str("error"))
            put("light", colors.str("errorLight"))
          },
        )
        put(
          "info",
          buildJsonObject {
            put("DEFAULT", colors.str("info"))
            put("light", colors.str("infoLight"))
          },
        )
        put("overlay", buildJsonObject { put("DEFAULT", colors.str("overlay")) })
        put(
          "border",
          buildJsonObject {
            put("DEFAULT", colors.str("border"))
            put("secondary", colors.str("borderSecondary"))
            put("focus", colors.str("borderFocus"))
          },
        )
      },
    )
    put(
      "spacing",
      buildJsonObject {
        put("xs", spacing.str("xs"))
        put("sm", spacing.str("sm"))
        put("md", spacing.str("md"))
        put("lg", spacing.str("lg"))
        put("xl", spacing.str("xl"))
        put("2xl", spacing.str("xxl"))
        put("3xl", spacing.str("xxxl"))
      },
    )
    put(
      "borderRadius",
      buildJsonObject {
        put("none", radius.str("none"))
        put("sm", radius.str("sm"))
        put("DEFAULT", radius.str("md"))
        put("md", radius.str("md"))
        put("lg", radius.str("lg"))
        put("xl", radius.str("xl"))
        put("full", radius.str("full"))
      },
    )
    put(
      "boxShadow",
      buildJsonObject {
        put("none", shadows.str("none"))
        put("sm", shadows.str("sm"))
        put("DEFAULT", shadows.str("md"))
        put("md", shadows.str("md"))
        put("lg", shadows.str("lg"))
        put("xl", shadows.str("xl"))
      },
    )
    put(
      "transitionDuration",
      buildJsonObject {
        put("fast", transitions.str("fast").substringBefore(' '))
        put("DEFAULT", transitions.str("normal").substringBefore(' '))
        put("slow", transitions.str("slow").substringBefore(' '))
      },
    )
    put(
      "zIndex",
      buildJsonObject {
        for (k in listOf("hide", "base", "dropdown", "sticky", "fixed", "modal", "popover", "tooltip", "toast")) {
          put(k, JsonPrimitive(zIndex.str(k)))
        }
      },
    )
    put(
      "fontFamily",
      buildJsonObject {
        put("sans", fontFamily.str("sans"))
        put("serif", fontFamily.str("serif"))
        put("mono", fontFamily.str("mono"))
      },
    )
    put(
      "fontSize",
      buildJsonObject {
        for (k in listOf("xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl")) {
          put(k, fontSize.str(k))
        }
      },
    )
    put(
      "fontWeight",
      buildJsonObject {
        for (k in listOf("light", "normal", "medium", "semibold", "bold")) {
          put(k, JsonPrimitive(fontWeight.str(k)))
        }
      },
    )
    put(
      "lineHeight",
      buildJsonObject {
        for (k in listOf("tight", "normal", "relaxed")) {
          put(k, JsonPrimitive(lineHeight.str(k)))
        }
      },
    )
  }
}
