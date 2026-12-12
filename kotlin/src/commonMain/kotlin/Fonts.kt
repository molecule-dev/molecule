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

enum class FontRole { Sans, Serif, Mono }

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
}

val fontsKey = Key<FontBook>("fonts")
val LocalFonts = staticCompositionLocalOf<FontBook?> { null }

class FontBook {
  val definitions get() = bundledFonts
  private val current = mutableStateMapOf<FontRole, BundledFont>()

  fun setFont(packageName: String) {
    val font = definitions.single { it.packageName == packageName }
    current[font.role] = font
  }

  fun getFont(role: FontRole) = current[role]

  fun hasFont(role: FontRole) = role in current

  fun getFontConfig() = current.toMap()

  fun hasFontConfig() = current.isNotEmpty()

  fun resetFonts() = current.clear()

  @Composable
  fun family(role: FontRole): FontFamily {
    val selected = getFont(role)
    if (selected == null || selected.faces.isEmpty()) {
      return when (role) {
        FontRole.Sans -> FontFamily.SansSerif
        FontRole.Serif -> FontFamily.Serif
        FontRole.Mono -> FontFamily.Monospace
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
  }
}
