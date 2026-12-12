package dev.molecule

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.molecule.resources.Res
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class Strings(
  private val entries: Map<String, String>,
  val language: String = "en",
) {
  fun t(
    key: String,
    fallback: String = key,
    values: Map<String, String> = emptyMap(),
  ): String = Regex("\\{\\{(.*?)}}").replace(entries[key] ?: fallback) { values[it.groupValues[1]] ?: it.value }
}

class Tokens(
  val theme: JsonObject,
  val family: androidx.compose.ui.text.font.FontFamily? = null,
) {
  private fun token(
    group: String,
    key: String,
  ) = theme
    .getValue(group)
    .jsonObject
    .getValue(key)
    .jsonPrimitive.content

  private fun size(
    group: String,
    key: String,
  ) = token(group, key).removeSuffix("px").toInt().dp

  val gap = size("spacing", "md")
  val control = size("spacing", "xxxl")
  val width = size("breakpoints", "mobileL")

  val shapes get() =
    Shapes(
      extraSmall = RoundedCornerShape(size("borderRadius", "sm")),
      small = RoundedCornerShape(size("borderRadius", "md")),
      medium = RoundedCornerShape(size("borderRadius", "lg")),
      large = RoundedCornerShape(size("borderRadius", "xl")),
      extraLarge = RoundedCornerShape(size("borderRadius", "xl")),
    )

  private fun style(
    size: String,
    weight: String = "normal",
    line: String = "normal",
  ): TextStyle {
    val typography = theme.getValue("typography").jsonObject

    fun metric(
      group: String,
      key: String,
    ) = typography
      .getValue(group)
      .jsonObject
      .getValue(key)
      .jsonPrimitive.content
    val scaled = metric("fontSize", size).removeSuffix("rem").toFloat() * 16
    return TextStyle(
      fontFamily = family,
      fontSize = scaled.sp,
      fontWeight = FontWeight(metric("fontWeight", weight).toInt()),
      lineHeight =
        (
          scaled *
            metric("lineHeight", line).toFloat()
        ).sp,
    )
  }

  val typography get() =
    Typography(
      displayLarge = style("5xl", "bold", "tight"),
      displayMedium = style("4xl", "bold", "tight"),
      displaySmall = style("3xl", "bold", "tight"),
      headlineLarge = style("3xl", "semibold", "tight"),
      headlineMedium = style("2xl", "semibold", "tight"),
      headlineSmall = style("xl", "semibold", "tight"),
      titleLarge = style("xl", "medium"),
      titleMedium = style("base", "medium"),
      titleSmall = style("sm", "medium"),
      bodyLarge = style("base"),
      bodyMedium = style("sm"),
      bodySmall = style("xs"),
      labelLarge = style("sm", "medium"),
      labelMedium = style("xs", "medium"),
      labelSmall = style("xs", "normal"),
    )

  fun color(name: String): Color {
    val raw = token("colors", name)
    if (raw.startsWith("#")) return Color(0xff000000L or raw.drop(1).toLong(16))
    val (r, g, b, a) =
      raw
        .removePrefix("rgba(")
        .removeSuffix(")")
        .split(",")
        .map { it.trim().toFloat() }
    return Color(r / 255, g / 255, b / 255, a)
  }
}

val LocalTokens = staticCompositionLocalOf<Tokens> { error("Missing MoleculeTheme") }
val LocalStrings = staticCompositionLocalOf { Strings(emptyMap()) }

@Composable
fun t(
  key: String,
  fallback: String = key,
  values: Map<String, String> = emptyMap(),
) = LocalStrings.current.t(key, fallback, values)

data class Language(
  val code: String,
  val name: String,
)

suspend fun languages(): List<Language> =
  Res
    .readBytes("files/languages.txt")
    .decodeToString()
    .lineSequence()
    .filter { it.isNotBlank() }
    .map {
      Language(it.substringBefore(' '), it.substringAfter(' '))
    }.toList()

internal fun resolveLanguage(
  requested: String,
  available: List<Language>,
): String {
  val tag = requested.trim().replace('_', '-')
  return available.find { it.code.equals(tag, true) }?.code
    ?: available.find { it.code.equals(tag.substringBefore('-'), true) }?.code
    ?: "en"
}

internal fun direction(code: String) = if (code in setOf("ar", "fa", "he", "ur")) LayoutDirection.Rtl else LayoutDirection.Ltr

private suspend fun entries(language: String): Map<String, String> {
  val packs = Json.parseToJsonElement(Res.readBytes("files/locales/$language.json").decodeToString()).jsonObject
  return packs.values.flatMap { it.jsonObject.entries }.associate { it.key to it.value.jsonPrimitive.content }
}

suspend fun loadStrings(language: String): Strings {
  val selected = resolveLanguage(language, languages())
  val fallback = entries("en")
  return Strings(if (selected == "en") fallback else fallback + entries(selected), selected)
}

@Composable
fun MoleculeTheme(
  glass: Boolean,
  dark: Boolean,
  locale: String,
  fonts: FontBook? = null,
  content: @Composable () -> Unit,
) {
  val tokens by produceState<Tokens?>(null, glass, dark) {
    val themes = Json.parseToJsonElement(Res.readBytes("files/themes.json").decodeToString()).jsonArray
    value = Tokens(themes[(if (glass) 2 else 0) + (if (dark) 1 else 0)].jsonObject)
  }
  val strings by produceState<Strings?>(null, locale) { value = loadStrings(locale) }
  val base = tokens ?: return
  val family = if (fonts?.hasFont(FontRole.Sans) == true)fonts.family(FontRole.Sans) else null
  val design = androidx.compose.runtime.remember(base, family) { if (family == null)base else Tokens(base.theme, family) }
  val palette = if (dark) darkColorScheme() else lightColorScheme()
  val scheme =
    palette.copy(
      primary = design.color("primary"),
      onPrimary = design.color("textInverse"),
      background = design.color("background"),
      onBackground = design.color("text"),
      surface = design.color("surface"),
      onSurface = design.color("text"),
      secondary = design.color("secondary"),
      onSecondary = design.color("textInverse"),
      primaryContainer = design.color("primaryLight"),
      onPrimaryContainer = design.color("text"),
      secondaryContainer = design.color("secondaryLight"),
      onSecondaryContainer = design.color("text"),
      tertiary = design.color("info"),
      onTertiary = design.color("textInverse"),
      tertiaryContainer = design.color("infoLight"),
      onTertiaryContainer = design.color("text"),
      surfaceTint = design.color("primary"),
      surfaceVariant = design.color("surfaceSecondary"),
      surfaceContainerLowest = design.color("background"),
      surfaceContainerLow = design.color("surface"),
      surfaceContainer = design.color("surfaceSecondary"),
      surfaceContainerHigh = design.color("backgroundSecondary"),
      surfaceContainerHighest = design.color("backgroundTertiary"),
      outlineVariant = design.color("borderSecondary"),
      onError = design.color("textInverse"),
      errorContainer = design.color("errorLight"),
      onErrorContainer = design.color("text"),
      scrim = design.color("overlay"),
      error = design.color("error"),
      outline = design.color("border"),
      onSurfaceVariant = design.color("textSecondary"),
    )
  val translations = strings ?: return
  CompositionLocalProvider(
    LocalTokens provides design,
    LocalFonts provides fonts,
    LocalStrings provides translations,
    LocalLayoutDirection provides direction(translations.language),
  ) {
    MaterialTheme(colorScheme = scheme, shapes = design.shapes, typography = design.typography, content = content)
  }
}
