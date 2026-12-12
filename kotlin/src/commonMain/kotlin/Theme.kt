package dev.molecule

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import dev.molecule.resources.Res
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class Strings(
  private val entries: Map<String, String>,
) {
  fun t(
    key: String,
    fallback: String = key,
    values: Map<String, String> = emptyMap(),
  ): String = Regex("\\{\\{(.*?)}}").replace(entries[key] ?: fallback) { values[it.groupValues[1]] ?: it.value }
}

class Tokens(
  val theme: JsonObject,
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

suspend fun loadStrings(language: String): Strings {
  require(language.matches(Regex("[a-z]{2,3}(-[A-Z]{2})?")))
  val packs = Json.parseToJsonElement(Res.readBytes("files/locales/$language.json").decodeToString()).jsonObject
  return Strings(packs.values.flatMap { it.jsonObject.entries }.associate { it.key to it.value.jsonPrimitive.content })
}

@Composable
fun MoleculeTheme(
  glass: Boolean,
  dark: Boolean,
  locale: String,
  content: @Composable () -> Unit,
) {
  val tokens by produceState<Tokens?>(null, glass, dark) {
    val themes = Json.parseToJsonElement(Res.readBytes("files/themes.json").decodeToString()).jsonArray
    value = Tokens(themes[(if (glass) 2 else 0) + (if (dark) 1 else 0)].jsonObject)
  }
  val strings by produceState<Strings?>(null, locale) { value = loadStrings(locale) }
  val design = tokens ?: return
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
      error = design.color("error"),
      outline = design.color("border"),
      onSurfaceVariant = design.color("textSecondary"),
    )
  val translations = strings ?: return
  CompositionLocalProvider(LocalTokens provides design, LocalStrings provides translations) {
    MaterialTheme(colorScheme = scheme, content = content)
  }
}
