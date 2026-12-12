package dev.molecule
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import org.jetbrains.compose.resources.Font
import org.jetbrains.compose.resources.FontResource

enum class FontRole { Sans, Serif, Mono, Icon }

enum class FontSourceType { Google, Bunny, Local, System, Custom }

data class FontFaceDescriptor(
  val file: String,
  val weight: String = "400",
  val style: String = "normal",
  val variable: Boolean = false,
  val format: String? = null,
  val unicodeRange: String? = null,
)

data class FontSource(
  val type: FontSourceType,
  val url: String? = null,
  val preconnect: List<String> = emptyList(),
  val faces: List<FontFaceDescriptor> = emptyList(),
)

data class FontGlyphs(
  val codepoints: Map<String, Int>,
  val filledFamily: String? = null,
) {
  fun codepoint(name: String): Int? = codepoints[name]
}

data class FontDefinition(
  val family: String,
  val role: FontRole,
  val fallbacks: List<String> = emptyList(),
  val source: FontSource = FontSource(FontSourceType.System),
  val glyphs: FontGlyphs? = null,
  val utilityCss: String? = null,
  val nativeFiles: List<String> = emptyList(),
)

data class SetFontOptions(
  val basePath: String? = null,
)

val systemSans =
  FontDefinition(
    family = "system-ui",
    role = FontRole.Sans,
    fallbacks = listOf("-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "sans-serif"),
  )

val systemSerif =
  FontDefinition(
    family = "Georgia",
    role = FontRole.Serif,
    fallbacks = listOf("Cambria", "Times New Roman", "Times", "serif"),
  )

val systemMono =
  FontDefinition(
    family = "ui-monospace",
    role = FontRole.Mono,
    fallbacks = listOf("SFMono-Regular", "Menlo", "Monaco", "Consolas", "monospace"),
  )

fun buildFontFamily(font: FontDefinition): String {
  fun quote(name: String): String =
    if (' ' in name && !name.startsWith("'") && !name.startsWith("\"")) {
      "'$name'"
    } else {
      name
    }
  return (listOf(font.family) + font.fallbacks).joinToString(", ") { quote(it) }
}

fun isAbsoluteFontFileUrl(file: String): Boolean =
  file.startsWith("http://") || file.startsWith("https://") || file.startsWith("//") || file.startsWith("data:")

fun resolveFontBasePath(basePath: String? = null): String {
  val raw = basePath?.trim().orEmpty()
  if (raw.isEmpty() || raw == "." || raw == "./" || raw == "/") return "/fonts"
  val stripped = raw.removePrefix("./").trim('/')
  return if (stripped.isEmpty()) "/fonts" else "/$stripped"
}

fun resolveFontFaceUrl(
  file: String,
  basePath: String? = null,
): String {
  if (isAbsoluteFontFileUrl(file)) return file
  val cleanFile = file.trimStart('/')
  return "${resolveFontBasePath(basePath)}/$cleanFile"
}

data class NativeFace(
  val name: String,
  val resource: FontResource,
  val weight: Int,
  val italic: Boolean,
  val variable: Boolean,
)

data class BundledFont(
  val id: String,
  val family: String,
  val role: FontRole,
  val faces: List<NativeFace> = emptyList(),
) {
  val packageName get() = "@molecule/app-fonts-" + id

  fun toDefinition(): FontDefinition =
    FontDefinition(
      family = family,
      role = role,
      fallbacks =
        when (role) {
          FontRole.Sans -> systemSans.fallbacks
          FontRole.Serif -> systemSerif.fallbacks
          FontRole.Mono -> systemMono.fallbacks
          FontRole.Icon -> emptyList()
        },
    )
}

val fontsKey = Key<FontBook>("fonts")
val LocalFonts = staticCompositionLocalOf<FontBook?> { null }

class FontBook {
  val definitions get() = bundledFonts
  private val current = mutableStateMapOf<FontRole, BundledFont>()
  private val customDefinitions = mutableStateMapOf<FontRole, FontDefinition>()

  fun setFont(packageName: String) {
    val font =
      definitions.singleOrNull { it.packageName == packageName }
        ?: throw IllegalArgumentException("Unknown font package '$packageName'")
    current[font.role] = font
    customDefinitions[font.role] = font.toDefinition()
  }

  fun setFontDefinition(
    definition: FontDefinition,
    options: SetFontOptions = SetFontOptions(),
  ) {
    if (options.basePath != null) {
      resolveFontBasePath(options.basePath)
    }
    customDefinitions[definition.role] = definition
  }

  fun getFont(role: FontRole) = current[role]

  fun getFontDefinition(role: FontRole): FontDefinition? = customDefinitions[role] ?: current[role]?.toDefinition()

  fun hasFont(role: FontRole) = role in current || role in customDefinitions

  fun getFontConfig() = current.toMap()

  fun getResolvedFontConfig(): Map<FontRole, FontDefinition> =
    buildMap {
      put(FontRole.Sans, getFontDefinition(FontRole.Sans) ?: systemSans)
      put(FontRole.Serif, getFontDefinition(FontRole.Serif) ?: systemSerif)
      put(FontRole.Mono, getFontDefinition(FontRole.Mono) ?: systemMono)
      getFontDefinition(FontRole.Icon)?.let { put(FontRole.Icon, it) }
    }

  fun hasFontConfig() = current.isNotEmpty() || customDefinitions.isNotEmpty()

  fun resetFonts() {
    current.clear()
    customDefinitions.clear()
  }

  @Composable
  fun family(role: FontRole): FontFamily {
    val selected = getFont(role)
    if (selected == null || selected.faces.isEmpty()) {
      return when (role) {
        FontRole.Sans -> FontFamily.SansSerif
        FontRole.Serif -> FontFamily.Serif
        FontRole.Mono -> FontFamily.Monospace
        FontRole.Icon -> FontFamily.Default
      }
    }
    val static = selected.faces.filterNot { it.variable }
    val fonts =
      static
        .map { face ->
          Font(face.resource, FontWeight(face.weight), if (face.italic) FontStyle.Italic else FontStyle.Normal)
        }.toMutableList()
    for (face in selected.faces.filter { it.variable }) {
      val style = if (face.italic)FontStyle.Italic else FontStyle.Normal
      for (weight in listOf(400, 500, 600, 700)) {
        if (static.none { it.weight == weight && it.italic == face.italic }) {
          fonts.add(Font(face.resource, FontWeight(weight), style, FontVariation.Settings(FontVariation.weight(weight))))
        }
      }
    }
    return FontFamily(fonts)
  }
}

@Composable
fun moleculeFont(role: FontRole): FontFamily {
  val book = LocalFonts.current
  return book?.family(role) ?: when (role) {
    FontRole.Sans -> FontFamily.SansSerif
    FontRole.Serif -> FontFamily.Serif
    FontRole.Mono -> FontFamily.Monospace
    FontRole.Icon -> FontFamily.Default
  }
}
